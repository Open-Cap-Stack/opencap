/**
 * Issue #1419: `getCompanyByCompanyId` 404s a company that exists, once the
 * `companies` table exceeds one page.
 *
 * The handler reads the whole table and matches in memory — correctly, because
 * ZeroDB cannot filter inside `row_data`, which is this handler's whole reason
 * for existing. But it passes no `limit`, and `zerodbService.queryTable`
 * defaults to 100:
 *
 *     const result = await zerodbService.queryTable(TABLE_NAME, {});   // <- no limit
 *     const found = excludePendingClaim(rows).find(r => r.companyId === companyId);
 *     if (!found) return res.status(404).json({ message: 'Company not found' });
 *
 * So the in-memory `.find()` can only see the first 100 rows, and anything past
 * them is reported as not existing.
 *
 * WHY THIS IS WORSE THAN A SLOW ENDPOINT, and why it is worth a test rather
 * than a one-line limit bump: the failure is a 404 on a row that EXISTS, which
 * is byte-identical to the row genuinely not existing, to #1091's ownership
 * early-out, and to a `pending_claim` row being correctly hidden. #1419 points
 * out that this is what made #1104 expensive to diagnose, and that a future fix
 * to #1104 could be tested and appear not to work.
 *
 * Made worse by the shared table (#1188): FOUR models declare `companies` —
 * `Company`, `Migration`, `integrationModel`, `investmentTrackerModel` — so
 * migration bookkeeping occupies slots in the same 100-row page as real
 * companies, and the effective capacity for actual companies is lower than 100.
 *
 * THE FIX IS PAGINATION, NOT A BIGGER NUMBER. Raising the limit to 1000 (the
 * convention elsewhere in this codebase for read-then-filter-in-JS) moves the
 * cliff rather than removing it, and leaves the same silent-404 failure waiting
 * at a different row count. These tests therefore assert the PROPERTY — a
 * company is found wherever it sits in the table — rather than asserting a
 * particular limit value, so a future change of page size cannot quietly
 * reintroduce the bug.
 */

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
}));

jest.mock('../../services/emailService', () => ({
  sendOnboardingComplete: jest.fn().mockResolvedValue(undefined),
}));

const zerodbService = require('../../services/zerodbService');
const controller = require('../../controllers/Company');

const USER = { userId: 'u_1', id: 'u_1', role: 'super_admin', companyId: 'COMP-1', email: 'a@b.c' };

/**
 * A fake `companies` table that honours skip/limit the way ZeroDB does, and
 * DEFAULTS TO 100 when no limit is given — the exact behaviour that produces
 * the bug. A mock that returned everything regardless would make these tests
 * unfalsifiable.
 */
function tableOf(rows) {
  zerodbService.queryTable.mockImplementation(async (_table, options = {}) => {
    const limit = options.limit === undefined ? 100 : options.limit;
    const skip = options.skip || 0;
    const page = rows.slice(skip, skip + limit);
    return { data: page.map((r, i) => ({ row_id: `r${skip + i}`, row_data: r })) };
  });
}

/** `n` real companies, plus the shared-table noise #1188 describes. */
function manyCompanies(n, targetAt) {
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    if (i === targetAt) {
      rows.push({ companyId: 'COMP-TARGET', CompanyName: 'Target Co', CompanyType: 'startup' });
    } else {
      rows.push({ companyId: `COMP-${i}`, CompanyName: `Co ${i}`, CompanyType: 'startup' });
    }
    // #1188: Migration rows share this table and consume page slots.
    if (i % 10 === 0) rows.push({ migrationId: `m${i}`, appliedAt: '2026-01-01' });
  }
  return rows;
}

function mockReqRes(companyId, user = USER) {
  return {
    req: { params: { companyId }, query: {}, body: {}, user },
    res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
  };
}

const statusesOf = (res) => res.status.mock.calls.map((c) => c[0]);
const bodyOf = (res) => res.json.mock.calls[0][0];

beforeEach(() => jest.clearAllMocks());

describe('#1419 a company must be found wherever it sits in the table', () => {
  it('finds a company on the first page (the case that always worked)', async () => {
    tableOf(manyCompanies(50, 10));
    const { req, res } = mockReqRes('COMP-TARGET');
    await controller.getCompanyByCompanyId(req, res);

    expect(statusesOf(res)).not.toContain(404);
    expect(bodyOf(res).companyId || bodyOf(res).company?.companyId).toBe('COMP-TARGET');
  });

  it('finds a company past row 100 — THE BUG', async () => {
    // Pre-fix: 404 on a row that exists.
    tableOf(manyCompanies(300, 250));
    const { req, res } = mockReqRes('COMP-TARGET');
    await controller.getCompanyByCompanyId(req, res);

    expect(statusesOf(res)).not.toContain(404);
    expect(bodyOf(res).companyId || bodyOf(res).company?.companyId).toBe('COMP-TARGET');
  });

  it('finds a company past row 1000, so the fix is not just a bigger page', async () => {
    // Raising the limit to 1000 — the convention elsewhere for
    // read-then-filter-in-JS — would pass the test above and fail this one,
    // having moved the cliff rather than removed it.
    tableOf(manyCompanies(2500, 2200));
    const { req, res } = mockReqRes('COMP-TARGET');
    await controller.getCompanyByCompanyId(req, res);

    expect(statusesOf(res)).not.toContain(404);
    expect(bodyOf(res).companyId || bodyOf(res).company?.companyId).toBe('COMP-TARGET');
  });

  it('finds a company on the very last row', async () => {
    const rows = manyCompanies(400, 0);
    rows.push({ companyId: 'COMP-LAST', CompanyName: 'Last Co', CompanyType: 'startup' });
    tableOf(rows);

    const { req, res } = mockReqRes('COMP-LAST');
    await controller.getCompanyByCompanyId(req, res);

    expect(statusesOf(res)).not.toContain(404);
  });

  it('stops paging once the company is found, rather than reading the whole table', async () => {
    // The target is on page 1 of a very large table. Continuing to page is a
    // self-inflicted load problem on an endpoint that already has its answer.
    tableOf(manyCompanies(5000, 5));
    const { req, res } = mockReqRes('COMP-TARGET');
    await controller.getCompanyByCompanyId(req, res);

    expect(statusesOf(res)).not.toContain(404);
    expect(zerodbService.queryTable.mock.calls.length).toBeLessThan(5);
  });
});

describe('#1419 a 404 must still mean "not found", not "gave up"', () => {
  it('404s a company that genuinely does not exist', async () => {
    tableOf(manyCompanies(300, 10));
    const { req, res } = mockReqRes('COMP-NOPE');
    await controller.getCompanyByCompanyId(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('terminates on an empty table', async () => {
    tableOf([]);
    const { req, res } = mockReqRes('COMP-NOPE');
    await controller.getCompanyByCompanyId(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('does not loop forever when the store keeps returning the same page', async () => {
    // Defensive: a store that ignores `skip` would otherwise spin. The guard
    // is a bounded number of pages, so a misbehaving adapter degrades to a
    // 404 rather than hanging the request.
    zerodbService.queryTable.mockResolvedValue({
      data: [{ row_id: 'r0', row_data: { companyId: 'COMP-0', CompanyName: 'Co 0' } }],
    });

    const { req, res } = mockReqRes('COMP-NOPE');
    await controller.getCompanyByCompanyId(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(zerodbService.queryTable.mock.calls.length).toBeLessThan(100);
  });
});

describe('#1419 the claim and tenancy rules must survive pagination', () => {
  it('still hides a pending_claim company found on a later page', async () => {
    // excludePendingClaim is load-bearing on this path, per the handler's own
    // comment. Paging must not reintroduce an unclaimed company.
    const rows = manyCompanies(300, 0);
    rows.push({ companyId: 'COMP-UNCLAIMED', CompanyName: 'Unclaimed', status: 'pending_claim' });
    tableOf(rows);

    const { req, res } = mockReqRes('COMP-UNCLAIMED');
    await controller.getCompanyByCompanyId(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('does not return claim secrets for a company found on a later page', async () => {
    // The field names here are the ones actually STORED. My first draft used
    // `claimToken`/`claimTokenExpiry` and failed — but that was a fixture
    // error, not a leak: grepping every writer shows the system stores only
    // `claimTokenHash` / `claimTokenExpires` / `claimContactEmail`, and the
    // raw `claimToken` exists solely as a request-body variable in
    // companyClaimController. Recorded so the next reader does not re-chase a
    // leak that is not there — and so this asserts the real fields.
    const rows = manyCompanies(300, 0);
    rows.push({
      companyId: 'COMP-TOKEN', CompanyName: 'Token Co', CompanyType: 'startup',
      claimTokenHash: 'super-secret-hash',
      claimTokenExpires: '2027-01-01',
      claimContactEmail: 'owner@private.example',
    });
    tableOf(rows);

    const { req, res } = mockReqRes('COMP-TOKEN');
    await controller.getCompanyByCompanyId(req, res);

    const serialised = JSON.stringify(bodyOf(res));
    expect(serialised).not.toContain('super-secret-hash');
    expect(serialised).not.toContain('owner@private.example');
  });

  it('matches companyId exactly, not by prefix, across pages', async () => {
    // 'COMP-TARGET' must not be satisfied by 'COMP-TARGET-2'. ZeroDB
    // substring-matches string fields (#979) and the in-memory match is what
    // enforces exactness — widening the read must not weaken that.
    const rows = manyCompanies(200, 0);
    rows.push({ companyId: 'COMP-TARGET-2', CompanyName: 'Decoy', CompanyType: 'startup' });
    tableOf(rows);

    const { req, res } = mockReqRes('COMP-TARGET');
    await controller.getCompanyByCompanyId(req, res);

    const body = res.json.mock.calls[0]?.[0];
    if (!statusesOf(res).includes(404)) {
      expect(body.companyId || body.company?.companyId).toBe('COMP-TARGET');
    }
    expect(JSON.stringify(body)).not.toContain('Decoy');
  });
});
