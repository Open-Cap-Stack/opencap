'use strict';

/**
 * Issue #1067 — custom report access was decided by user identity alone
 *
 * The predicate had no company boundary anywhere:
 *
 *     const hasAccess =
 *       report.createdBy === user.userId ||
 *       report.isPublic ||                          // crossed companies
 *       report.sharedWith.includes(user.userId) ||  // crossed companies
 *       user.role === 'admin';                      // bare string (#1081)
 *
 * So an `isPublic` report was readable by EVERY authenticated user on the
 * platform rather than everyone in its company — and `executeCustomReport`
 * then RUNS it, returning the aggregated cap-table and financial data the
 * report selects, not just its metadata. That is the severe case: the leak is
 * the customer's numbers, not a report definition.
 *
 * THE FIX IS ORDERING, NOT REMOVAL
 *
 * Company became a precondition instead of one alternative among several.
 * `isPublic` and `sharedWith` are PRESERVED as intra-company mechanisms,
 * because they are real features — deleting them to close the leak would be a
 * worse outcome than the leak itself (the same judgement as #1042's
 * `companyId: null` global partners).
 *
 * So this suite asserts COMPOSITION, not just refusal: an isPublic report must
 * still reach a colleague in the owning company. A fix that scoped by company
 * while silently breaking sharing would pass a refusal-only suite, and would
 * be an outage disguised as a security fix — the #1066 lesson, where a wrong
 * mock made only the refusal cases pass.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/CustomReport', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn(),
  deleteOne: jest.fn(),
  countDocuments: jest.fn(),
}));
jest.mock('../../services/queryBuilderService', () => ({
  validateReportConfig: jest.fn().mockResolvedValue({ isValid: true, errors: [] }),
  executeReport: jest.fn().mockResolvedValue({ rows: [{ secret: 'VICTIM_REPORT_DATA' }] }),
  buildQuery: jest.fn().mockReturnValue({}),
}));
jest.mock('../../services/zerodbService', () => ({
  insertRow: jest.fn(), queryTable: jest.fn(), updateRows: jest.fn(), deleteRows: jest.fn(),
}));

const CustomReport = require('../../models/CustomReport');
const queryBuilderService = require('../../services/queryBuilderService');
const controller = require('../../controllers/customReportController');

const VICTIM_CO = 'spacetime-industries';
const ATTACKER_CO = 'ainative-studio';

const victimReport = (over = {}) => ({
  reportId: 'rep-victim',
  name: 'VICTIM_REPORT_MARKER',
  companyId: VICTIM_CO,
  createdBy: 'victim-user',
  isPublic: false,
  sharedWith: [],
  status: 'active',
  config: { dataSource: 'stakeholders', fields: ['name'] },
  ...over,
});

const OUTSIDER = { userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const OUTSIDER_ADMIN = { userId: 'atk-admin', role: 'admin', companyId: ATTACKER_CO };
const COLLEAGUE = { userId: 'colleague', role: 'founder', companyId: VICTIM_CO };
const CREATOR = { userId: 'victim-user', role: 'founder', companyId: VICTIM_CO };
const PLATFORM = { userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, { params = {}, query = {}, body = {} } = {}) => {
  const res = mkRes();
  await controller[handler]({ params, query, body, user }, res, jest.fn());
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  CustomReport.findOne.mockResolvedValue(victimReport());
  CustomReport.find.mockResolvedValue([]);
  CustomReport.countDocuments.mockResolvedValue(0);
  CustomReport.updateOne.mockResolvedValue({ modifiedCount: 1 });
  CustomReport.deleteOne.mockResolvedValue({ deletedCount: 1 });
  queryBuilderService.validateReportConfig.mockResolvedValue({ isValid: true, errors: [] });
  queryBuilderService.executeReport.mockResolvedValue({ rows: [{ secret: 'VICTIM_REPORT_DATA' }] });
});

describe('Issue #1067 — isPublic must not cross company boundaries', () => {
  it('an outsider cannot read a public report from another company', async () => {
    CustomReport.findOne.mockResolvedValue(victimReport({ isPublic: true }));

    const res = await call('getCustomReport', OUTSIDER, { params: { id: 'rep-victim' } });

    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain('VICTIM_REPORT_MARKER');
  });

  it('an outsider cannot EXECUTE a public report from another company', async () => {
    // The severe case: executing returns the aggregated financial data, not
    // just the report definition.
    CustomReport.findOne.mockResolvedValue(victimReport({ isPublic: true }));

    const res = await call('executeCustomReport', OUTSIDER, { params: { id: 'rep-victim' } });

    expect(res.statusCode).toBe(403);
    expect(queryBuilderService.executeReport).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).not.toContain('VICTIM_REPORT_DATA');
  });

  it('a COLLEAGUE in the owning company CAN still read a public report', async () => {
    // Composition, not refusal. isPublic is a real intra-company feature and
    // must keep working — a fix that broke it would be an outage dressed as a
    // security fix.
    CustomReport.findOne.mockResolvedValue(victimReport({ isPublic: true }));

    const res = await call('getCustomReport', COLLEAGUE, { params: { id: 'rep-victim' } });

    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.body)).toContain('VICTIM_REPORT_MARKER');
  });

  it('a colleague is still refused a NON-public report they do not own', async () => {
    // Company membership alone is not access — the sharing rules still apply
    // within the company.
    const res = await call('getCustomReport', COLLEAGUE, { params: { id: 'rep-victim' } });

    expect(res.statusCode).toBe(403);
  });
});

describe('Issue #1067 — sharedWith must not cross company boundaries', () => {
  it('an outsider named in sharedWith is still refused', async () => {
    CustomReport.findOne.mockResolvedValue(victimReport({ sharedWith: ['atk'] }));

    const res = await call('getCustomReport', OUTSIDER, { params: { id: 'rep-victim' } });

    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain('VICTIM_REPORT_MARKER');
  });

  it('a colleague named in sharedWith CAN read it', async () => {
    CustomReport.findOne.mockResolvedValue(victimReport({ sharedWith: ['colleague'] }));

    const res = await call('getCustomReport', COLLEAGUE, { params: { id: 'rep-victim' } });

    expect(res.statusCode).toBe(200);
  });
});

describe('Issue #1067 — the bare admin comparison (#1081 shape)', () => {
  it('a plain admin at another company cannot read the report', async () => {
    // `user.role === 'admin'` was an access alternative. Post-#1007 admin is
    // company-scoped, so this granted cross-tenant reads.
    const res = await call('getCustomReport', OUTSIDER_ADMIN, { params: { id: 'rep-victim' } });

    expect(res.statusCode).toBe(403);
  });

  it.each([
    ['updateCustomReport', 'updateOne', { name: 'tampered' }],
    ['deleteCustomReport', 'deleteOne', {}],
  ])('%s refuses a plain admin from another company and writes nothing', async (handler, fn, body) => {
    const res = await call(handler, OUTSIDER_ADMIN, { params: { id: 'rep-victim' }, body });

    expect(res.statusCode).toBe(403);
    // A 403 that arrives after the write has run has already mutated or
    // destroyed another company's report.
    expect(CustomReport[fn]).not.toHaveBeenCalled();
  });

  it('a platform operator may still cross companies', async () => {
    const res = await call('getCustomReport', PLATFORM, { params: { id: 'rep-victim' } });

    expect(res.statusCode).toBe(200);
  });
});

describe('Issue #1067 — the creator keeps full control', () => {
  it('the creator can read their own report', async () => {
    const res = await call('getCustomReport', CREATOR, { params: { id: 'rep-victim' } });

    expect(res.statusCode).toBe(200);
  });

  it('the creator can update their own report', async () => {
    const res = await call('updateCustomReport', CREATOR, {
      params: { id: 'rep-victim' }, body: { name: 'renamed' },
    });

    expect(res.statusCode).not.toBe(403);
    expect(CustomReport.updateOne).toHaveBeenCalled();
  });
});

describe('untenanted reports (#970)', () => {
  it('a report with no companyId is refused even to a same-named creator', async () => {
    // #970: indeterminable tenancy is denied. The creator path is still
    // reachable for tenanted rows (asserted above), so this is not an outage.
    CustomReport.findOne.mockResolvedValue({
      reportId: 'rep-orphan', name: 'ORPHAN_MARKER', createdBy: 'victim-user',
      isPublic: true, sharedWith: [], config: {},
    });

    const res = await call('getCustomReport', CREATOR, { params: { id: 'rep-orphan' } });

    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain('ORPHAN_MARKER');
  });
});

describe('anti-vacuity', () => {
  it('the suite is not passing because everything is refused', async () => {
    CustomReport.findOne.mockResolvedValue(victimReport({ isPublic: true }));

    const colleague = await call('getCustomReport', COLLEAGUE, { params: { id: 'rep-victim' } });
    const creator = await call('getCustomReport', CREATOR, { params: { id: 'rep-victim' } });

    expect(colleague.statusCode).toBe(200);
    expect(creator.statusCode).toBe(200);
  });
});
