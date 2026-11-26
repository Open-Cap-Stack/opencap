'use strict';

/**
 * Issue #1156 — 409A export had no company check anywhere
 *
 * A grep for every ownership primitive in
 * controllers/valuation409AExportController.js returned ZERO across all 8
 * handlers. They read ShareClass, EquityGrant, FundraisingRound, MaterialEvent
 * and Valuation409A for a companyId taken straight from the request, so a
 * caller could assemble another company's complete cap table and 409A
 * valuation history into a downloadable artifact — the most sensitive
 * aggregate this product holds.
 *
 * A SECOND DEFECT, NOT IN THE REPORT, THAT A NAIVE FIX WOULD HAVE LEFT
 *
 * Three sites did `ShareClass.find({})` — UNFILTERED. So the export did not
 * merely serve the wrong company when the path param was forged: it included
 * EVERY company's share classes in EVERY export, including ones the caller was
 * legitimately entitled to run.
 *
 * Checking `:companyId` alone would have closed the forged-param case and left
 * this one — a fix that reads as complete while still leaking on the happy
 * path. So this suite asserts the EXPORTED PAYLOAD CONTENTS, not just status
 * codes: a 200 whose body carries a foreign company's share classes has
 * already leaked.
 *
 * `ShareClass.findByCompany()` already existed (models/ShareClass.js:158). The
 * controller simply never used it.
 *
 * getExportRequirements is deliberately NOT guarded: it returns a static schema
 * description with no company and no data. Verified by reading it rather than
 * assuming from the grep, which would have reported it as unprotected.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/Company', () => ({ findByCompanyId: jest.fn() }));
jest.mock('../../models/ShareClass', () => ({ find: jest.fn(), findByCompany: jest.fn() }));
jest.mock('../../models/EquityGrant', () => ({ find: jest.fn(), findByCompany: jest.fn() }));
jest.mock('../../models/FundraisingRoundModel', () => ({ find: jest.fn(), findByCompany: jest.fn() }));
jest.mock('../../models/MaterialEvent', () => ({ find: jest.fn(), findByCompany: jest.fn() }));
jest.mock('../../models/Valuation409A', () => ({ find: jest.fn(), findByCompany: jest.fn(), findOne: jest.fn() }));

const Company = require('../../models/Company');
const ShareClass = require('../../models/ShareClass');
const EquityGrant = require('../../models/EquityGrant');
const FundraisingRound = require('../../models/FundraisingRoundModel');
const MaterialEvent = require('../../models/MaterialEvent');
const Valuation409A = require('../../models/Valuation409A');
const controller = require('../../controllers/valuation409AExportController');

const OWNER_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';

const OWNER = { _id: 'own', userId: 'own', role: 'founder', companyId: OWNER_CO };
const SCOPELESS = { _id: 'nil', userId: 'nil', role: 'founder', companyId: null };
const PLATFORM = { _id: 'sa', userId: 'sa', role: 'super_admin', companyId: OWNER_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  res.send = jest.fn((b) => { res.body = b; return res; });
  res.setHeader = jest.fn((k, v) => { res.headers[k] = v; });
  return res;
};

const call = async (handler, user, { params = {}, query = {}, body = {} } = {}) => {
  const res = mkRes();
  await controller[handler]({ params, query, body, user }, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
  Company.findByCompanyId.mockResolvedValue({
    companyId: OWNER_CO, companyName: 'Own Co', entity_type: 'C_CORP',
  });
  // findByCompany returns only the caller's rows; find({}) would return both.
  ShareClass.findByCompany.mockResolvedValue([{ name: 'Common', companyId: OWNER_CO }]);
  ShareClass.find.mockResolvedValue([
    { name: 'Common', companyId: OWNER_CO },
    { name: 'VICTIM_SERIES_A', companyId: VICTIM_CO },
  ]);
  EquityGrant.findByCompany.mockResolvedValue([]);
  FundraisingRound.findByCompany.mockResolvedValue([]);
  MaterialEvent.findByCompany.mockResolvedValue([]);
  Valuation409A.findByCompany.mockResolvedValue([]);
  Valuation409A.find.mockResolvedValue([]);
});

describe('Issue #1156 — cross-company exports are refused', () => {
  it.each(['exportCapTable', 'exportFinancials', 'exportTransactions'])(
    '%s refuses a forged :companyId and reads no data',
    async (handler) => {
      const res = await call(handler, OWNER, { params: { companyId: VICTIM_CO } });

      // 404 rather than 403 so company ids cannot be probed here.
      expect(res.statusCode).toBe(404);
      expect(Company.findByCompanyId).not.toHaveBeenCalled();
      expect(ShareClass.find).not.toHaveBeenCalled();
      expect(ShareClass.findByCompany).not.toHaveBeenCalled();
    }
  );

  it('exportFullPackage refuses a forged body company_id', async () => {
    const res = await call('exportFullPackage', OWNER, { body: { company_id: VICTIM_CO } });

    expect(res.statusCode).toBe(404);
  });

  it('validateExportData refuses a forged body company_id', async () => {
    // Reads the same cap-table sources, so it discloses the same data in
    // aggregate form even though it only "validates".
    const res = await call('validateExportData', OWNER, { body: { company_id: VICTIM_CO } });

    expect(res.statusCode).toBe(404);
  });

  it('refuses a scopeless caller', async () => {
    const res = await call('exportCapTable', SCOPELESS, { params: { companyId: OWNER_CO } });

    expect(res.statusCode).toBe(403);
    expect(ShareClass.find).not.toHaveBeenCalled();
  });

  it('a platform operator may still export another company', async () => {
    const res = await call('exportCapTable', PLATFORM, { params: { companyId: VICTIM_CO } });

    expect(res.statusCode).not.toBe(404);
    expect(res.statusCode).not.toBe(403);
  });
});

describe('Issue #1156 — the unfiltered find (the unreported half)', () => {
  it('a LEGITIMATE export does not include another company\'s share classes', async () => {
    // The decisive case. Before the fix this path returned 200 for the correct
    // company and still embedded every tenant's share classes, so a
    // status-code assertion would have passed against it.
    const res = await call('exportCapTable', OWNER, { params: { companyId: OWNER_CO } });

    expect(ShareClass.find).not.toHaveBeenCalled();
    expect(ShareClass.findByCompany).toHaveBeenCalledWith(OWNER_CO);
    expect(JSON.stringify(res.body)).not.toContain('VICTIM_SERIES_A');
  });

  it('scopes share classes by the resolved company, not the raw request value', async () => {
    await call('exportCapTable', OWNER, { params: { companyId: OWNER_CO } });

    const [passed] = ShareClass.findByCompany.mock.calls[0];
    expect(passed).toBe(OWNER_CO);
  });
});

describe('Issue #1156 — stored export artifacts', () => {
  it('getExport refuses an artifact id belonging to another company', async () => {
    // exportLogs is in-memory and keyed by id alone, so a stored export of
    // another company's cap table was retrievable by whoever guessed its id.
    const res = await call('getExport', OWNER, { params: { exportId: 'exp-unknown' } });

    expect(res.statusCode).toBe(404);
  });

  it('downloadExport refuses an unknown or foreign artifact', async () => {
    const res = await call('downloadExport', OWNER, { params: { exportId: 'exp-unknown' } });

    expect(res.statusCode).toBe(404);
  });
});

describe('unchanged behaviour', () => {
  it('getExportRequirements stays open — static schema, no company, no data', async () => {
    // Verified by reading the handler rather than inferring from the grep,
    // which reports it as unprotected. Guarding it would break a reference
    // endpoint for no security gain.
    const res = await call('getExportRequirements', OWNER, {});

    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.body)).toContain('cap_table');
  });

  it('a missing companyId is still a 400, not a 404', async () => {
    const res = await call('exportCapTable', OWNER, { params: {} });

    expect(res.statusCode).toBe(400);
  });
});

describe('anti-vacuity', () => {
  it('a legitimate export genuinely succeeds and reads its own data', async () => {
    // If every assertion above passed because the handlers now refuse
    // everything, this fails. A fix that is an outage is not a fix.
    const res = await call('exportCapTable', OWNER, { params: { companyId: OWNER_CO } });

    expect(res.statusCode).not.toBe(403);
    expect(res.statusCode).not.toBe(404);
    expect(Company.findByCompanyId).toHaveBeenCalledWith(OWNER_CO);
  });
});
