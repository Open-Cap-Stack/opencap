'use strict';

/**
 * Issue #2026 — the Mercury statement importer could never resolve a company
 * name, so every imported bank statement was named
 * `Mercury_Statement_<month>_Company.pdf` for every company, every time.
 *
 * `controllers/mercuryImportController.js:76-80`, before:
 *
 *   const companyResult = await zerodbService.queryRows(
 *       'companies',
 *       { _id: companyId },
 *       { limit: 1 }
 *   );
 *
 * ## THREE INDEPENDENT REASONS IT COULD NOT WORK
 *
 * Each alone is fatal. Worth enumerating because a fix addressing only one
 * would still leave the lookup broken, and because the issue as filed named
 * only the second.
 *
 *   1. WRONG IDENTIFIER SPACE. `req.user.companyId` is a `companyId` business
 *      id — `company_<uuid>`, minted in `Company.create` and declared
 *      `{ required: true, unique: true }` (models/Company.js:54). `_id` is a
 *      separate client-synthesised field (ZeroDBModel.js:613). The filter
 *      compared a value from one space against a field from another, so it
 *      matches nothing even on a store that CAN evaluate it. This suite proves
 *      that independently of ZeroDB's limits, below.
 *   2. UNFILTERABLE FIELD. `_id` lives inside `row_data`, and ZeroDB cannot
 *      filter inside `row_data` — the documented reason `findOne`/`findById`
 *      carry a client-side fallback scan at all (ZeroDBModel._scanPagesFor,
 *      #1222). `queryRows` sends the filter through as a query-string param
 *      with NO such fallback (zerodbService.js:2443-2456), so the remote path
 *      returns zero rows structurally.
 *   3. SHARED TABLE, NO ROW-TYPE PREDICATE. `companies` is ONE physical table
 *      behind FOUR models (#1636 item 3): Company (`companyId`), Migration,
 *      integrationModel and investmentTrackerModel, the last three stamping a
 *      `_type` discriminator. A raw service-layer read applies no row-type
 *      term, so a loosely-matching filter could name a document after a
 *      migration record or an integration module.
 *
 * `Company.findByCompanyId` answers all three: business-id keyed, routed
 * through `baseModel.findOne` so it inherits the #1222 fallback scan, and it
 * applies `isCompanyRow` so a foreign row on the shared table is rejected.
 *
 * ## WHY IT SURVIVED A TEST SUITE THAT ASSERTED THE FEATURE
 *
 * `tests/unit/controllers/mercuryImportController.test.js` already asserted
 * `Mercury_Statement_2026-01_Acme Corp.pdf` and PASSED. Its mock stubbed
 * `queryRows` to answer the same company row REGARDLESS OF THE FILTER it was
 * handed. A mock that ignores the query cannot test a query bug: the suite
 * asserted the feature while mocking away the only thing broken about it.
 *
 * So this suite does the opposite. It models the store's real filtering
 * behaviour — `row_data` is opaque to the server-side filter — and lets the
 * controller's own choice of lookup decide the outcome. The old filter fails
 * here for the same reason it failed in production, and no stub conceals it.
 *
 * ## THE FALLBACK IS DELIBERATELY RETAINED
 *
 * A company legitimately may have no reachable `companies` row: #1104 records
 * exactly that for ainative-studio, the FIRST CUSTOMER, which has share
 * classes and equity plans but no resolvable company row. The import must
 * still succeed and still produce a usefully-named file, so the lookup stays
 * non-fatal. Asserted below, because a fix that started throwing would break a
 * real customer's statement import to fix a filename.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';
process.env.ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('hex');

const request = require('supertest');
const express = require('express');

jest.mock('../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    if (req.headers.authorization === 'Bearer admin-token') {
      req.user = { userId: 'user-1', role: 'admin', companyId: 'company_acme_uuid' };
    }
    next();
  },
}));

jest.mock('../../middleware/rbacMiddleware', () => ({
  hasRole: () => (req, res, next) =>
    req.user ? next() : res.status(401).json({ message: 'Authentication required' }),
  hasPermission: () => (req, res, next) => next(),
}));

const mockGetStatements = jest.fn();
const mockDownloadStatementPdf = jest.fn();
jest.mock('../../services/mercuryService', () => ({
  getStatements: mockGetStatements,
  downloadStatementPdf: mockDownloadStatementPdf,
}));

/**
 * The `companies` table as it really is: FOUR models' rows in one table, each
 * field inside `row_data`. `row_id` is the only top-level, server-filterable
 * identifier — `_id` and `companyId` both live in `row_data`.
 */
const COMPANY_ROW = {
  row_id: 'zrow_company_1',
  row_data: {
    _id: '507f1f77bcf86cd799439011', // synthesised by ZeroDBModel, inside row_data
    companyId: 'company_acme_uuid', // the business id the JWT carries
    name: 'Acme Corporation',
  },
};

/** #1636 item 3: a Migration row, sharing the physical table. */
const MIGRATION_ROW = {
  row_id: 'zrow_migration_1',
  row_data: { _type: 'migration', name: 'add-vesting-columns' },
};

/** #1636 item 3: an integration module, sharing the physical table. */
const INTEGRATION_ROW = {
  row_id: 'zrow_integration_1',
  row_data: { _type: 'integration_module', IntegrationID: 'INT-1', name: 'QuickBooks' },
};

const COMPANIES_TABLE = [COMPANY_ROW, MIGRATION_ROW, INTEGRATION_ROW];

/**
 * Models ZeroDB's ACTUAL server-side filtering: only top-level row metadata is
 * filterable, and `row_data` is opaque. So a filter naming any field inside
 * `row_data` — `_id` and `companyId` alike — matches NOTHING remotely.
 *
 * This is the premise the old code violated, and modelling it rather than
 * stubbing a return value is the whole point of this suite.
 */
const serverSideFilter = (rows, filter) => {
  const keys = Object.keys(filter || {});
  if (keys.length === 0) return rows;
  // `row_id` is the only top-level filterable key on a ZeroDB row.
  if (keys.every((k) => k === 'row_id')) {
    return rows.filter((r) => r.row_id === filter.row_id);
  }
  // Anything else names a field inside `row_data`, which the server cannot see.
  return [];
};

const mockQueryRows = jest.fn();
const mockInsertRow = jest.fn();
const mockQueryTable = jest.fn();

// `jest.mock` factories are hoisted above the fixture consts, so the
// implementations are installed in `beforeEach` rather than inline here.
jest.mock('../../services/zerodbService', () => ({
  queryRows: mockQueryRows,
  insertRow: mockInsertRow,
  // `queryTable` is what the model layer's fallback scan reads through, so the
  // client-side rescue path has to be reachable for the fix to be exercised
  // end to end rather than mocked around.
  queryTable: mockQueryTable,
  // `projectId` and `initialize` are REQUIRED on this mock, not incidental.
  // ZeroDBModel._ensureInitialized (ZeroDBModel.js:443-449) calls
  // `zerodbService.initialize(token)` whenever AINATIVE_API_TOKEN is set and
  // `projectId` is falsy. Omitting them made the model layer throw
  // "initialize is not a function" — which the controller's try/catch then
  // swallowed into the FALLBACK name, so this suite's central assertion failed
  // for a reason that had nothing to do with the bug under test. An incomplete
  // mock of the dependency produces exactly the symptom being fixed, which is
  // the most misleading possible failure here.
  projectId: 'proj_test',
  initialize: jest.fn(async () => undefined),
}));

let app;
beforeAll(() => {
  app = express();
  app.use(express.json());
  app.use('/api/v1/integrations/mercury', require('../../routes/v1/mercuryRoutes'));
});

beforeEach(() => {
  jest.clearAllMocks();
  mockGetStatements.mockResolvedValue({
    statements: [{ id: 'stmt_1', month: '2026-03', url: 'https://mercury.com/s.pdf' }],
  });
  mockDownloadStatementPdf.mockResolvedValue(Buffer.from('pdf-bytes'));

  mockQueryRows.mockImplementation(async (table, filter) => ({
    data: table === 'companies' ? serverSideFilter(COMPANIES_TABLE, filter) : [],
  }));
  mockInsertRow.mockImplementation(async () => ({ data: [{ row_id: 'zrow_doc_1' }] }));

  // `queryTable` is the model layer's read. It receives the filter under a
  // `filter` key (ZeroDBModel.find), and the SAME server-side limitation
  // applies: a filter naming a `row_data` field matches nothing. That is
  // precisely why `findOne` then re-reads with NO filter and matches in JS —
  // the #1222 fallback scan — and modelling both halves is what lets this
  // suite exercise the real rescue path rather than mock around it.
  mockQueryTable.mockImplementation(async (table, opts = {}) => {
    if (table !== 'companies') return { data: [] };
    const { filter, skip = 0, limit = 100 } = opts;
    const matched = serverSideFilter(COMPANIES_TABLE, filter);
    return { data: matched.slice(skip, skip + limit).map((r) => ({ ...r })) };
  });
});

const ENDPOINT = '/api/v1/integrations/mercury/import-statements';

const importStatements = () =>
  request(app)
    .post(ENDPOINT)
    .set('Authorization', 'Bearer admin-token')
    .send({ accountId: 'acc_1', startDate: '2026-03-01', endDate: '2026-03-31' });

const documentName = () => {
  const call = mockInsertRow.mock.calls.find(([table]) => table === 'documents');
  return call?.[1]?.name;
};

describe('#2026 Mercury statement import must resolve the real company name', () => {
  describe('ANTI-VACUITY: the premise, asserted rather than assumed', () => {
    it('the old `{ _id: companyId }` filter matches nothing on this store model', () => {
      // Reason 2: `_id` is inside `row_data`, which the server cannot filter.
      expect(serverSideFilter(COMPANIES_TABLE, { _id: 'company_acme_uuid' })).toHaveLength(0);
    });

    it('it still matches nothing even when given a real `_id` value', () => {
      // Separating reason 2 from reason 1: the filter fails on the FIELD, not
      // merely on the value. So "pass the right id" would not have fixed it.
      expect(
        serverSideFilter(COMPANIES_TABLE, { _id: COMPANY_ROW.row_data._id })
      ).toHaveLength(0);
    });

    it('the JWT companyId and the row `_id` are different identifier spaces', () => {
      // Reason 1, independent of ZeroDB's limits: these two values are not
      // equal and never were, so the comparison was wrong on its own terms.
      expect(COMPANY_ROW.row_data.companyId).not.toBe(COMPANY_ROW.row_data._id);
      expect(COMPANY_ROW.row_data.companyId).toBe('company_acme_uuid');
    });

    it('the shared `companies` table holds non-company rows', () => {
      // Reason 3 (#1636 item 3): a lookup with no row-type predicate could
      // name a document after a migration record or an integration module.
      const names = COMPANIES_TABLE.map((r) => r.row_data.name);
      expect(names).toContain('add-vesting-columns');
      expect(names).toContain('QuickBooks');
      // And they are distinguishable only by the absence of `companyId`.
      expect(MIGRATION_ROW.row_data.companyId).toBeUndefined();
      expect(INTEGRATION_ROW.row_data.companyId).toBeUndefined();
    });

    it('a company row IS present, so a failure to find it is the code, not the fixture', () => {
      // Without this, "name not resolved" could just mean "no such company".
      expect(
        COMPANIES_TABLE.filter((r) => r.row_data.companyId === 'company_acme_uuid')
      ).toHaveLength(1);
    });
  });

  describe('REPRODUCTION: the statement filename', () => {
    it('names the file with the real company name, not the fallback', async () => {
      const res = await importStatements();

      expect(res.status).toBe(200);
      // Before the fix: 'Mercury_Statement_2026-03_Company.pdf', every time.
      expect(documentName()).toBe('Mercury_Statement_2026-03_Acme Corporation.pdf');
      expect(documentName()).not.toContain('_Company.pdf');
    });

    it('does not resolve the name through a raw `_id` filter on `companies`', async () => {
      await importStatements();

      // The seam itself, not just its output: a future refactor that went back
      // to a raw unfilterable read would satisfy nothing above but fail here.
      const idFilteredReads = mockQueryRows.mock.calls.filter(
        ([table, filter]) => table === 'companies' && filter && '_id' in filter
      );
      expect(idFilteredReads).toHaveLength(0);
    });
  });

  describe('OVER-DENIAL CONTROLS: the fix must not make things worse', () => {
    it('still imports the statement when no company row resolves', async () => {
      // #1104: ainative-studio, the FIRST CUSTOMER, has no resolvable company
      // row. The import must still succeed — a usefully-named bank statement
      // the customer can download beats a 500 over a filename.
      const Company = require('../../models/Company');
      const spy = jest.spyOn(Company, 'findByCompanyId').mockResolvedValue(null);
      try {
        const res = await importStatements();
        expect(res.status).toBe(200);
        expect(res.body.imported).toHaveLength(1);
        expect(documentName()).toBe('Mercury_Statement_2026-03_Company.pdf');
      } finally {
        spy.mockRestore();
      }
    });

    it('still imports the statement when the lookup throws', async () => {
      // The lookup is decoration on a filename; it must never be able to fail
      // the import of a real bank statement.
      const Company = require('../../models/Company');
      const spy = jest
        .spyOn(Company, 'findByCompanyId')
        .mockRejectedValue(new Error('ZeroDB unreachable'));
      try {
        const res = await importStatements();
        expect(res.status).toBe(200);
        expect(res.body.imported).toHaveLength(1);
        expect(documentName()).toBe('Mercury_Statement_2026-03_Company.pdf');
      } finally {
        spy.mockRestore();
      }
    });

    it('does not name the document after a migration or integration row', async () => {
      // Reason 3 asserted on the live path: the resolver applies `isCompanyRow`.
      const res = await importStatements();
      expect(res.status).toBe(200);
      expect(documentName()).not.toContain('add-vesting-columns');
      expect(documentName()).not.toContain('QuickBooks');
    });
  });

  describe('REGRESSION GUARDS: the rest of the import is untouched', () => {
    it('the document row still carries the caller company and statement metadata', async () => {
      await importStatements();
      const call = mockInsertRow.mock.calls.find(([table]) => table === 'documents');
      expect(call[1]).toMatchObject({
        companyId: 'company_acme_uuid',
        source: 'mercury',
        type: 'bank_statement',
        category: 'financial',
        mercuryStatementId: 'stmt_1',
        statementMonth: '2026-03',
      });
    });

    it('the PDF bytes still reach the document row', async () => {
      await importStatements();
      const call = mockInsertRow.mock.calls.find(([table]) => table === 'documents');
      expect(call[1].fileContentBase64).toBe(Buffer.from('pdf-bytes').toString('base64'));
    });

    it('resolves the name ONCE for a multi-statement import', async () => {
      // The lookup sits outside the per-statement loop and must stay there: a
      // refactor moving it inside would issue one read per statement.
      mockGetStatements.mockResolvedValue({
        statements: [
          { id: 'stmt_1', month: '2026-01', url: 'https://mercury.com/1.pdf' },
          { id: 'stmt_2', month: '2026-02', url: 'https://mercury.com/2.pdf' },
          { id: 'stmt_3', month: '2026-03', url: 'https://mercury.com/3.pdf' },
        ],
      });
      const Company = require('../../models/Company');
      const spy = jest.spyOn(Company, 'findByCompanyId');
      try {
        const res = await importStatements();
        expect(res.body.imported).toHaveLength(3);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
