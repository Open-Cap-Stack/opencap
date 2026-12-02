'use strict';

/**
 * Issue #1676 residual — LEGACY invoices vanish from a date-filtered list.
 *
 * Invoices are written only through `databaseAdapter.create('Invoice', …)`
 * (billingService `createInvoice` and the Stripe `invoice.paid` handler).
 * Before #1680 that path wrote no `createdAt`, so every invoice written before
 * it carries only `issueDate`. `getInvoices` filters a date range on
 * `createdAt`, and an absent field satisfies no range bound in either matcher.
 * So a company asking for "invoices between X and Y" silently gets none of its
 * pre-#1680 invoices, and the totalCount it is shown is too low as well.
 *
 * Fix: a second pass keyed on `issueDate`, which every legacy invoice carries
 * (both writers always set it, defaulting to the creation time). Same design
 * as the email_tracking sweep in PR #2143:
 *   - no `$or` and no `$exists` (neither matcher implements them, #2017);
 *   - the issueDate pass is re-checked in JS, because the remote read path
 *     does not verify range operators (#1823), and keeps only rows with NO
 *     `createdAt` (for a row that has one, `createdAt` is authoritative);
 *   - legacy rows are appended AFTER the dated rows, matching the local
 *     comparator's "missing sort key goes last" rule (#1676 part 4).
 *
 * The rows below are shaped as the adapter really returns them: `row_id`
 * plus `row_data` fields, ISO-string timestamps, no `_id`.
 */

const path = require('path');

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/stripeService', () => ({
  isConfigured: jest.fn(() => false)
}));

const REPO = path.join(__dirname, '../..');
const DAY = 86400000;
const iso = (daysAgo) => new Date(Date.now() - daysAgo * DAY).toISOString();
const COMPANY = 'COMP-1676';

/** Invoice rows as stored. Legacy = written before #1680 (no createdAt). */
const fixtureRows = () => ([
  // Legacy, issued 10 days ago: inside the window, must be listed.
  { row_id: 'legacy-in', row_data: {
    invoiceId: 'INV-LEGACY-IN', companyId: COMPANY, status: 'paid', issueDate: iso(10), __v: 0
  } },
  // Legacy, issued 400 days ago: outside the window.
  { row_id: 'legacy-out', row_data: {
    invoiceId: 'INV-LEGACY-OUT', companyId: COMPANY, status: 'paid', issueDate: iso(400), __v: 0
  } },
  // Legacy, in the window, but a SIBLING tenant whose id contains ours.
  { row_id: 'legacy-sibling', row_data: {
    invoiceId: 'INV-LEGACY-SIBLING', companyId: `${COMPANY}-team`, status: 'paid', issueDate: iso(10), __v: 0
  } },
  // Legacy, in the window, different status (for the status-filter case).
  { row_id: 'legacy-draft', row_data: {
    invoiceId: 'INV-LEGACY-DRAFT', companyId: COMPANY, status: 'draft', issueDate: iso(12), __v: 0
  } },
  // Current, created 5 days ago: listed by the existing pass.
  { row_id: 'current-in', row_data: {
    invoiceId: 'INV-CUR-IN', companyId: COMPANY, status: 'paid',
    issueDate: iso(5), createdAt: iso(5), updatedAt: iso(5), __v: 0
  } },
  // Current, created 2 days ago with a BACKDATED issueDate. createdAt is
  // authoritative: listed once, by the existing pass, never by the legacy one.
  { row_id: 'current-backdated', row_data: {
    invoiceId: 'INV-CUR-BACKDATED', companyId: COMPANY, status: 'paid',
    issueDate: iso(400), createdAt: iso(2), updatedAt: iso(2), __v: 0
  } },
  // Current, created 400 days ago but with a recent issueDate. createdAt is
  // authoritative: the legacy pass must not pull it in.
  { row_id: 'current-out', row_data: {
    invoiceId: 'INV-CUR-OUT', companyId: COMPANY, status: 'paid',
    issueDate: iso(5), createdAt: iso(400), updatedAt: iso(400), __v: 0
  } }
]);

const range = () => ({ startDate: iso(30), endDate: iso(0) });

describe('#1676 residual — getInvoices date range includes legacy invoices', () => {
  describe('local engine, real adapter', () => {
    let BillingService;

    beforeEach(() => {
      jest.resetModules();
      jest.unmock('../../services/zerodbService');
      jest.unmock('../../services/databaseAdapter');
      // eslint-disable-next-line global-require
      const zerodb = require(path.join(REPO, 'services/zerodbService'));
      zerodb.useLocalFallback = true;
      zerodb.projectId = 'local-dev';
      zerodb._ensureInitialized = async () => {};
      zerodb.initialize = async () => {};
      // eslint-disable-next-line global-require
      const adapter = require(path.join(REPO, 'services/databaseAdapter'));
      adapter.initialized = true;
      adapter._ensureInitialized = async () => {};
      zerodb._localStore = { [adapter._modelToTableName('Invoice')]: fixtureRows() };
      // eslint-disable-next-line global-require
      BillingService = require(path.join(REPO, 'services/billingService'));
    });

    it('lists the in-window legacy invoice after the dated ones', async () => {
      const result = await BillingService.getInvoices(COMPANY, { ...range(), limit: 10 });
      expect(result.invoices.map((i) => i.invoiceId))
        .toEqual(['INV-CUR-BACKDATED', 'INV-CUR-IN', 'INV-LEGACY-IN', 'INV-LEGACY-DRAFT']);
      expect(result.totalCount).toBe(4);
      expect(result.totalPages).toBe(1);
    });

    it('never lists an out-of-window, sibling-tenant, or createdAt-authoritative row', async () => {
      const result = await BillingService.getInvoices(COMPANY, { ...range(), limit: 10 });
      const ids = result.invoices.map((i) => i.invoiceId);
      expect(ids).not.toContain('INV-LEGACY-OUT');
      expect(ids).not.toContain('INV-LEGACY-SIBLING');
      expect(ids).not.toContain('INV-CUR-OUT');
      expect(ids.filter((id) => id === 'INV-CUR-BACKDATED')).toHaveLength(1);
    });

    it('applies the status filter to the legacy pass too', async () => {
      const result = await BillingService.getInvoices(COMPANY, { ...range(), status: 'paid', limit: 10 });
      expect(result.invoices.map((i) => i.invoiceId))
        .toEqual(['INV-CUR-BACKDATED', 'INV-CUR-IN', 'INV-LEGACY-IN']);
      expect(result.totalCount).toBe(3);
    });

    it('paginates across the dated/legacy boundary without gaps or repeats', async () => {
      const p1 = await BillingService.getInvoices(COMPANY, { ...range(), status: 'paid', page: 1, limit: 2 });
      const p2 = await BillingService.getInvoices(COMPANY, { ...range(), status: 'paid', page: 2, limit: 2 });
      expect(p1.invoices.map((i) => i.invoiceId)).toEqual(['INV-CUR-BACKDATED', 'INV-CUR-IN']);
      expect(p2.invoices.map((i) => i.invoiceId)).toEqual(['INV-LEGACY-IN']);
      expect(p1.totalCount).toBe(3);
      expect(p2.totalPages).toBe(2);
    });

    it('leaves an unfiltered list unchanged (no legacy pass without a range)', async () => {
      const result = await BillingService.getInvoices(COMPANY, { limit: 50 });
      // Every row whose companyId matches, dated first.
      expect(result.invoices.slice(0, 3).map((i) => i.invoiceId))
        .toEqual(['INV-CUR-BACKDATED', 'INV-CUR-IN', 'INV-CUR-OUT']);
      expect(result.totalCount).toBe(result.invoices.length);
    });
  });

  describe('a remote read that does NOT verify range operators', () => {
    /**
     * #1823: the remote read path stays permissive on range operators, so the
     * issueDate pass may receive every row of the company. It must re-check
     * the range, the tenant and the missing createdAt in JS rather than trust
     * the wire.
     */
    let BillingService;
    let databaseAdapter;

    beforeEach(() => {
      jest.resetModules();
      jest.doMock('../../services/databaseAdapter', () => ({
        find: jest.fn(),
        count: jest.fn()
      }));
      // eslint-disable-next-line global-require
      databaseAdapter = require('../../services/databaseAdapter');
      // eslint-disable-next-line global-require
      BillingService = require('../../services/billingService');
      const all = fixtureRows().map((r) => ({ ...r.row_data, row_id: r.row_id }));
      databaseAdapter.find.mockImplementation(async (model, query) => {
        // Primary pass: a correct createdAt filter, newest first.
        if (query.createdAt) {
          return ['current-backdated', 'current-in'].map((id) => all.find((r) => r.row_id === id));
        }
        // Legacy pass: hand back EVERYTHING, operators ignored.
        return all;
      });
      databaseAdapter.count.mockResolvedValue(2);
    });

    afterEach(() => {
      jest.dontMock('../../services/databaseAdapter');
    });

    it('re-verifies the legacy candidates in JS', async () => {
      const result = await BillingService.getInvoices(COMPANY, { ...range(), status: 'paid', limit: 10 });
      expect(result.invoices.map((i) => i.invoiceId))
        .toEqual(['INV-CUR-BACKDATED', 'INV-CUR-IN', 'INV-LEGACY-IN']);
      expect(result.totalCount).toBe(3);
    });

    it('puts the legacy pass on the wire without $or or $exists', async () => {
      await BillingService.getInvoices(COMPANY, { ...range(), limit: 10 });
      const legacyCalls = databaseAdapter.find.mock.calls.filter(([, q]) => q.issueDate);
      expect(legacyCalls.length).toBeGreaterThan(0);
      for (const [model, q] of legacyCalls) {
        expect(model).toBe('Invoice');
        expect(q.companyId).toBe(COMPANY);
        expect(JSON.stringify(q)).not.toMatch(/\$or|\$exists/);
        expect(q.createdAt).toBeUndefined();
      }
    });
  });
});
