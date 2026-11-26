'use strict';

/**
 * Issue #916 — the custom report builder was a cross-tenant bulk-exfiltration
 * primitive, not a single-record IDOR.
 *
 * `services/reportAggregationService.js` queried any caller-named table with
 * `filter: {}` and `limit: 10000`, and nothing in the execution path ever
 * constrained the tenant. The route's hasRole() gate admits essentially every
 * authenticated role — including `investor`, `employee` and `client` — so the
 * lowest-privilege account on the platform could read raw rows from
 * `stakeholders`, `transactions`, `equity_grants` and `financial_reports`
 * across EVERY company. No target id had to be guessed: one request returned
 * other tenants' cap-table data directly.
 *
 * WHY THE SCOPE LIVES IN THE SERVICE
 *
 * Fixing only the two current controller call sites would leave the service
 * exploitable by the next caller that uses it. So companyId is enforced inside
 * executeReport/executeAggregation, and the three-state contract is deliberate:
 *
 *     a concrete id  -> confine to that company
 *     undefined      -> platform-wide, only reachable via an admin-resolved call
 *     null           -> REFUSED, so a missing scope can never be mistaken for
 *                       admin intent
 *
 * That last case is the important one: a two-state (truthy/falsy) contract is
 * exactly how the #832/#834/#845 falsy-fallback family happened.
 *
 * NOTE ON THE GUARDS
 *
 * The route-enumeration guard (#962) would NOT have caught this: it probes
 * routes carrying a path parameter, and `POST /preview` has none. This is a
 * third bug shape — "handler accepts a caller-specified data source and never
 * constrains it" — currently invisible to both guards. Recorded here so the
 * limitation is known rather than assumed away.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  initialize: jest.fn(),
}));

jest.mock('../../services/queryBuilderService', () => ({
  validateField: jest.fn(() => true),
  buildFilterQuery: jest.fn(() => ({})),
}));

const zeroDbService = require('../../services/zerodbService');
const aggregation = require('../../services/reportAggregationService');

const OWNER_CO = 'owner-company';
const ATTACKER_CO = 'attacker-company';

// Rows from two different tenants, as an unconstrained read would return.
const mixedRows = [
  { companyId: OWNER_CO, name: 'VICTIM_STAKEHOLDER', shares: 500000 },
  { companyId: ATTACKER_CO, name: 'MY_OWN_STAKEHOLDER', shares: 10 },
];

const report = {
  reportId: 'r1',
  dataSources: ['stakeholders'],
  fields: ['name', 'shares'],
  aggregations: [],
};

describe('Issue #916 — custom report company scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    zeroDbService.queryTable.mockResolvedValue(mixedRows);
  });

  describe('executeReport', () => {
    it('constrains the query to the given company', async () => {
      await aggregation.executeReport(report, {}, ATTACKER_CO);

      expect(zeroDbService.queryTable).toHaveBeenCalledWith(
        'stakeholders',
        expect.objectContaining({ filter: expect.objectContaining({ companyId: ATTACKER_CO }) })
      );
    });

    it('post-filters another tenant rows out of the result', async () => {
      // ZeroDB substring-matches string fields and does not post-filter reads,
      // so the filter alone is not sufficient — the victim row comes back and
      // must be dropped.
      const results = await aggregation.executeReport(report, {}, ATTACKER_CO);
      const serialized = JSON.stringify(results);

      expect(serialized).not.toContain('VICTIM_STAKEHOLDER');
      expect(serialized).not.toContain('500000');
    });

    it('REFUSES a null scope rather than reading platform-wide', async () => {
      // The whole #832/#834/#845 family came from treating a falsy scope as
      // "no filter". A null scope must throw, not widen the read.
      await expect(aggregation.executeReport(report, {}, null)).rejects.toThrow(/company scope/i);
      expect(zeroDbService.queryTable).not.toHaveBeenCalled();
    });

    it('allows an explicit platform-wide read for an admin-resolved call', async () => {
      await aggregation.executeReport(report, {}, undefined);

      expect(zeroDbService.queryTable).toHaveBeenCalledWith(
        'stakeholders',
        expect.objectContaining({ filter: {} })
      );
    });

    it('keeps a caller filter alongside the company constraint', async () => {
      await aggregation.executeReport(report, { status: 'active' }, ATTACKER_CO);

      const passed = zeroDbService.queryTable.mock.calls[0][1].filter;
      expect(passed.status).toBe('active');
      expect(passed.companyId).toBe(ATTACKER_CO);
    });

    it('cannot be tricked by a caller filter that sets companyId itself', async () => {
      // The company constraint is applied last, so a caller-supplied
      // companyId in the filter cannot override it.
      await aggregation.executeReport(report, { companyId: OWNER_CO }, ATTACKER_CO);

      expect(zeroDbService.queryTable.mock.calls[0][1].filter.companyId).toBe(ATTACKER_CO);
    });
  });

  describe('executeAggregation', () => {
    it('constrains the query to the given company', async () => {
      await aggregation.executeAggregation('transactions', [], ATTACKER_CO);

      expect(zeroDbService.queryTable).toHaveBeenCalledWith(
        'transactions',
        expect.objectContaining({ filter: { companyId: ATTACKER_CO } })
      );
    });

    it('post-filters another tenant rows out of the result', async () => {
      const results = await aggregation.executeAggregation('stakeholders', [], ATTACKER_CO);
      expect(JSON.stringify(results)).not.toContain('VICTIM_STAKEHOLDER');
    });

    it('REFUSES a null scope rather than reading platform-wide', async () => {
      await expect(aggregation.executeAggregation('stakeholders', [], null))
        .rejects.toThrow(/company scope/i);
      expect(zeroDbService.queryTable).not.toHaveBeenCalled();
    });

    it('still rejects an invalid table name', async () => {
      const queryBuilder = require('../../services/queryBuilderService');
      queryBuilder.validateField.mockReturnValueOnce(false);

      await expect(aggregation.executeAggregation('../../etc/passwd', [], ATTACKER_CO))
        .rejects.toThrow(/Invalid table name/i);
    });
  });

  // The sensitive tables named in the issue, each confirmed constrained.
  describe('every data source the builder exposes is constrained', () => {
    it.each(['stakeholders', 'transactions', 'equity_grants', 'financial_reports'])(
      '%s is queried with a company filter',
      async (table) => {
        await aggregation.executeReport(
          { ...report, dataSources: [table] }, {}, ATTACKER_CO
        );

        expect(zeroDbService.queryTable).toHaveBeenCalledWith(
          table,
          expect.objectContaining({
            filter: expect.objectContaining({ companyId: ATTACKER_CO }),
          })
        );
      }
    );
  });
});
