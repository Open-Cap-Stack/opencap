'use strict';

/**
 * Issue #971 — custom report preview 500'd for every caller, and the issue
 * named the wrong line.
 *
 * The reported error text —
 *
 *     Failed to get available fields: CustomReportField.find(...).sort is not a function
 *
 * — is `queryBuilderService.getAvailableFields`' own catch wrapper, NOT the
 * `customReportController` line the issue pointed at. That function is called
 * by `validateReportConfig` for every requested dataSource, and
 * `previewReport` calls `validateReportConfig`, which is why
 * POST /api/v1/reports/custom/preview failed for every caller regardless of
 * company. Fixing only the named line would have left the live outage in place.
 *
 * Both sites are fixed and both are covered here.
 *
 * ROOT CAUSE: ZeroDB's `find()` resolves to a plain ARRAY, so Mongoose's
 * `.sort()` query-builder method does not exist on it. Same class as #931
 * (`SAFE.find(...).populate`). The mocks below therefore resolve to plain
 * arrays — exactly what the real adapter returns — so the chaining cannot creep
 * back without failing here.
 *
 * Live-reproduced against production before the fix, as a real caller:
 *
 *     POST /api/v1/reports/custom/preview  -> HTTP 500
 *     {"success":false,"error":{"status":500,"message":
 *       "Failed to get available fields: CustomReportField.find(...).sort is not a function"}}
 *
 * A wider sweep for this pattern found 7 more identical `.sort().limit()`
 * chains in controllers/analyticsController.js. That file is UNMOUNTED, so it
 * is a #949/#1009 landmine rather than a live outage, and is tracked separately
 * as #1164.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/CustomReportField', () => ({ find: jest.fn() }));
jest.mock('../../models/CustomReport', () => ({
  create: jest.fn(), findOne: jest.fn(), find: jest.fn(),
  updateOne: jest.fn(), deleteOne: jest.fn(), countDocuments: jest.fn(),
}));
jest.mock('../../models/ReportFilter', () => ({ find: jest.fn() }));
jest.mock('../../services/reportAggregationService', () => ({ executeReport: jest.fn() }));
jest.mock('../../services/zerodbService', () => ({ insertRow: jest.fn(), listTables: jest.fn() }));

const CustomReportField = require('../../models/CustomReportField');

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const CALLER = { userId: 'u1', role: 'founder', companyId: 'ainative-studio' };

beforeEach(() => {
  jest.resetAllMocks();
});

describe('Issue #971 — queryBuilderService.getAvailableFields (the live-failing site)', () => {
  const queryBuilderService = require('../../services/queryBuilderService');

  it('does not throw on a plain array, and sorts by displayName', async () => {
    CustomReportField.find.mockResolvedValue([
      { fieldName: 'z', displayName: 'Zeta', dataSource: 'stakeholders', isActive: true },
      { fieldName: 'a', displayName: 'Alpha', dataSource: 'stakeholders', isActive: true },
    ]);

    const fields = await queryBuilderService.getAvailableFields('stakeholders');

    expect(fields.map((f) => f.displayName)).toEqual(['Alpha', 'Zeta']);
  });

  it('calls find() with the filter ALONE, never expecting a query builder back', async () => {
    // The decisive assertion: nothing downstream may depend on a chainable.
    CustomReportField.find.mockResolvedValue([]);

    await queryBuilderService.getAvailableFields('stakeholders');

    expect(CustomReportField.find).toHaveBeenCalledWith({
      dataSource: 'stakeholders',
      isActive: true,
    });
  });

  it('tolerates rows with no displayName', async () => {
    // The nullish guards are load-bearing: older rows predate these fields.
    CustomReportField.find.mockResolvedValue([
      { fieldName: 'a', dataSource: 'stakeholders', isActive: true },
      { fieldName: 'b', displayName: 'Bee', dataSource: 'stakeholders', isActive: true },
    ]);

    const fields = await queryBuilderService.getAvailableFields('stakeholders');

    expect(fields).toHaveLength(2);
  });

  it('tolerates find() resolving null', async () => {
    CustomReportField.find.mockResolvedValue(null);

    const fields = await queryBuilderService.getAvailableFields('stakeholders');

    expect(fields).toEqual([]);
  });

  it('does not mutate the array the model returned', async () => {
    // .slice() before .sort() — sorting in place would reorder a caller's or a
    // cache's array as a side effect.
    const rows = [
      { fieldName: 'z', displayName: 'Zeta', dataSource: 's', isActive: true },
      { fieldName: 'a', displayName: 'Alpha', dataSource: 's', isActive: true },
    ];
    CustomReportField.find.mockResolvedValue(rows);

    await queryBuilderService.getAvailableFields('stakeholders');

    expect(rows.map((r) => r.displayName)).toEqual(['Zeta', 'Alpha']);
  });

  it('propagates a real datastore failure rather than silently returning []', async () => {
    CustomReportField.find.mockRejectedValue(new Error('ZeroDB down'));

    await expect(queryBuilderService.getAvailableFields('stakeholders'))
      .rejects.toThrow(/Failed to get available fields/);
  });
});

describe('Issue #971 — customReportController.getAvailableFields (the site the issue named)', () => {
  const controller = require('../../controllers/customReportController');

  const call = (user, query = {}) => {
    const res = mkRes();
    const next = jest.fn();
    return Promise.resolve(
      controller.getAvailableFields({ params: {}, body: {}, query, user }, res, next)
    ).then(() => ({ res, next }));
  };

  it('groups fields by data source without a .sort chain', async () => {
    CustomReportField.find.mockResolvedValue([
      { fieldName: 'shares', dataSource: 'equity_grants', displayName: 'Shares' },
      { fieldName: 'name', dataSource: 'stakeholders', displayName: 'Name' },
    ]);

    const out = await call(CALLER);

    expect(out.res.statusCode).toBe(200);
    expect(Object.keys(out.res.body.fieldsByDataSource).sort())
      .toEqual(['equity_grants', 'stakeholders']);
    expect(out.next).not.toHaveBeenCalled();
  });

  it('tolerates rows missing displayName or dataSource', async () => {
    CustomReportField.find.mockResolvedValue([
      { fieldName: 'a', dataSource: 'stakeholders' },
      { fieldName: 'b' },
    ]);

    const out = await call(CALLER);

    expect(out.res.statusCode).toBe(200);
    expect(out.next).not.toHaveBeenCalled();
  });

  it('tolerates find() resolving null', async () => {
    CustomReportField.find.mockResolvedValue(null);

    const out = await call(CALLER);

    expect(out.res.statusCode).toBe(200);
  });

  it('still requires an authenticated user', async () => {
    const out = await call(null);

    expect(out.res.statusCode).toBe(401);
  });
});
