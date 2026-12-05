'use strict';

/**
 * Issue #2219 — POST /kyc/self-certify answers 400 with a leaked internal query
 * object, for a self-registered caller who HAS a companyId but no stakeholder
 * row, on a stakeholders table larger than the 10,000-row scan bound.
 *
 * ## The two defects, reproduced live
 *
 * 1. THE TRUNCATING SCAN. `assertInvestorInCompany` resolves the investor with
 *    `Investor.findOne({ investorId }, { throwOnInconclusiveScan: true })`. That
 *    resolves to `baseModel.findOne({ investorId, _type: 'investor' })`, whose
 *    server-side filter returns nothing for a caller with no stakeholder row,
 *    so it falls through to the client-side paged scan of `stakeholders`.
 *    Production has 13,278 rows and the scan bound is 10,000 (#1222), so the
 *    scan cannot reach the end and raises SCAN_INCONCLUSIVE.
 *
 *    The #1609 `selfOnly` relaxation at the top of `assertInvestorInCompany`
 *    only returns early when the company is ALSO absent (`!companyId`). A
 *    self-registered FOUNDER has a companyId, so the relaxation is skipped and
 *    the throwing scan runs — on the exact path #1609's docblock claimed "never
 *    reaches it". That is the live 400.
 *
 *    FIX: resolve by the server-side fast path and do NOT scan on the
 *    self-certify path. A self-certifier's identity is the control (proven in
 *    the controller); the company check only REFUSES when a stakeholder row
 *    exists and names a different company. A row that cannot be resolved must
 *    not break KYC for the one role that needs it.
 *
 * 2. THE LEAK. The controller's catch returned `err.message` verbatim, so the
 *    raw internal filter `{"investorId":"...","_type":"investor"}` and the
 *    table name reached a user-facing banner. The client must get a clean,
 *    human-readable message; the technical detail belongs in the server log.
 *
 * ## Why the fixture is 10,500 rows with the target absent
 *
 * The bug is invisible to any fixture smaller than the 10,000-row bound — which
 * is exactly why it survived every existing KYC test (they all stub
 * `Investor.findOne` to return null and so never exercise the real scan). This
 * file drives the REAL model over a stubbed transport holding more rows than the
 * bound, so merely raising the cap would not pass it.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';
process.env.AINATIVE_API_TOKEN = 'test-token';

const ZERODB_MAX_SCAN_ROWS = 10_000; // 50 pages x 200 (#1222)

// ---------------------------------------------------------------------------
// Part A — the service resolves a self-certifier past the scan bound.
//
// Against the REAL Investor model over a stubbed zerodbService, so the 10,000
// row bound is genuinely reached rather than simulated. The whole point is
// that a fix which merely raised the cap would still fail here.
// ---------------------------------------------------------------------------

describe('#2219 self-certify resolves past the stakeholders scan bound', () => {
  let kycService;
  let zerodbService;
  let KYCVerification;
  let KYCAuditLog;

  const INVESTOR_ID = 'INV-SELFREG-FOUNDER';
  const COMPANY = 'founder-co';

  const SELF_CERT = {
    investorType: 'individual',
    legalName: 'QA Founder',
    attestationAgreed: true,
    attestations: ['income_over_200k'],
  };

  beforeEach(() => {
    jest.resetModules();

    // A stakeholders table with MORE rows than the scan bound, none of which is
    // our investor — the live production shape (13,278 rows, no row for a
    // self-registered founder). The unfiltered scan therefore runs to the bound
    // and can never confirm the absence.
    const stakeholderRows = Array.from({ length: ZERODB_MAX_SCAN_ROWS + 500 }, (_, i) => ({
      row_id: `row-${i}`,
      row_data: { _id: `id-${i}`, investorId: `INV-OTHER-${i}`, _type: 'investor', companyId: 'someone-else' },
    }));

    jest.doMock('../../services/zerodbService', () => ({
      initialize: jest.fn().mockResolvedValue(true),
      isInitialized: jest.fn().mockReturnValue(true),
      createTable: jest.fn().mockResolvedValue({}),
      insertRow: jest.fn(async (table, body) => ({ row_id: 'new-row', row_data: body.row_data })),
      updateRows: jest.fn().mockResolvedValue({ modified: 0 }),
      deleteRows: jest.fn().mockResolvedValue({}),
      assertRealQuery: jest.fn((r) => r),
      // The only call that matters: a filtered query finds nothing (ZeroDB
      // cannot filter inside row_data for our absent investor); an unfiltered
      // scan honours skip/limit over the oversized table.
      queryTable: jest.fn(async (table, options = {}) => {
        const { filter = {}, skip = 0, limit = 100 } = options;
        if (filter && Object.keys(filter).length > 0) {
          return { data: [], total: 0 };
        }
        return { data: stakeholderRows.slice(skip, skip + limit), total: stakeholderRows.length };
      }),
    }));

    jest.doMock('../../models/KYCVerification', () => ({
      create: jest.fn(async (d) => ({ ...d })),
      find: jest.fn(async () => []),
      findOne: jest.fn(),
      findOneAndUpdate: jest.fn(),
      STATUSES: ['draft', 'submitted', 'under_review', 'approved', 'rejected', 'info_requested', 'expired'],
      VERIFICATION_TYPES: ['self_certification', 'document_review', 'third_party_letter'],
      OFFERING_TYPES: ['506b', '506c', 'general'],
    }));

    jest.doMock('../../models/KYCAuditLog', () => ({
      create: jest.fn().mockResolvedValue({}),
      find: jest.fn().mockResolvedValue([]),
    }));

    zerodbService = require('../../services/zerodbService');
    KYCVerification = require('../../models/KYCVerification');
    KYCAuditLog = require('../../models/KYCAuditLog');
    kycService = require('../../services/kycVerificationService');
  });

  afterEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();
  });

  it('a self-certifying founder with a company but no stakeholder row succeeds, and does not run the truncating scan', async () => {
    // RED on current main: assertInvestorInCompany runs
    // Investor.findOne({ investorId, _type:'investor' }, { throwOnInconclusiveScan:true }),
    // which scans the oversized table and throws SCAN_INCONCLUSIVE.
    const result = await kycService.submitSelfCertification(
      INVESTOR_ID,
      COMPANY,
      SELF_CERT,
      { selfOnly: true },
    );

    expect(result.status).toBe('approved');
    expect(result.verificationId).toMatch(/^kyc_/);
    expect(KYCVerification.create).toHaveBeenCalled();

    // The resolve-by-id fast path must NOT fall through to a full-table scan.
    // The scan is an UNFILTERED read ({}), so no unfiltered query may be issued
    // against the stakeholders table on the self-certify path.
    const unfilteredStakeholderScans = zerodbService.queryTable.mock.calls.filter(
      ([table, opts]) =>
        table === 'stakeholders'
        && (!opts || !opts.filter || Object.keys(opts.filter).length === 0),
    );
    expect(unfilteredStakeholderScans).toHaveLength(0);
  });

  it('does NOT 500/throw an inconclusive-scan error (preserves #1609 reachability)', async () => {
    await expect(
      kycService.submitSelfCertification(INVESTOR_ID, COMPANY, SELF_CERT, { selfOnly: true }),
    ).resolves.toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Part B — the controller never leaks the internal query object.
// ---------------------------------------------------------------------------

describe('#2219 the user-facing error is sanitized', () => {
  let kycController;
  let kycService;

  function mockRes() {
    return {
      statusCode: null,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
  }

  beforeEach(() => {
    jest.resetModules();
    kycController = require('../../controllers/kycController');
    kycService = require('../../services/kycVerificationService');
  });

  afterEach(() => jest.restoreAllMocks());

  it('maps a SCAN_INCONCLUSIVE error to a clean message with no internal field names or query shape', async () => {
    // The exact error the model raises today, leaked verbatim before the fix.
    const leaky = new Error(
      'Scan of stakeholders was inconclusive after 10000 rows seeking '
      + '{"investorId":"INV-X","_type":"investor"}; absence could not be confirmed.',
    );
    leaky.code = 'SCAN_INCONCLUSIVE';
    leaky.tableName = 'stakeholders';
    jest.spyOn(kycService, 'submitSelfCertification').mockRejectedValue(leaky);

    const req = {
      user: { userId: 'INV-X', role: 'investor', companyId: 'founder-co' },
      body: { investorType: 'individual', legalName: 'QA', attestationAgreed: true },
    };
    const res = mockRes();
    await kycController.submitSelfCertification(req, res);

    const serialized = JSON.stringify(res.body);
    // The raw filter object, its field names, the row count and table name must
    // all be absent from the response the client receives.
    expect(serialized).not.toContain('investorId');
    expect(serialized).not.toContain('_type');
    expect(serialized).not.toContain('investor"');
    expect(serialized).not.toContain('10000');
    expect(serialized).not.toContain('stakeholders');
    expect(serialized).not.toMatch(/\{.*investorId.*\}/);

    // It must still be a well-formed failure with a human-readable message.
    expect(res.body.success).toBe(false);
    expect(typeof res.body.error).toBe('string');
    expect(res.body.error.length).toBeGreaterThan(0);
    // A 5xx is appropriate for an internal lookup failure the caller cannot fix
    // by changing their input — never a 400 that invites the #1609 retry loop.
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
  });

  it('still surfaces ordinary validation errors (they are safe and actionable)', async () => {
    // A genuine input error — e.g. attestationAgreed false — must still reach
    // the caller as a 400 with its real, non-sensitive message.
    jest.spyOn(kycService, 'submitSelfCertification').mockRejectedValue(
      new Error('attestationAgreed must be true to self-certify'),
    );

    const req = {
      user: { userId: 'INV-X', role: 'investor', companyId: 'founder-co' },
      body: { investorType: 'individual', legalName: 'QA', attestationAgreed: false },
    };
    const res = mockRes();
    await kycController.submitSelfCertification(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/attestationAgreed/);
  });

  it('still returns 409 for a standing rejection (KYC_REJECTED_STANDS unchanged)', async () => {
    const err = new Error('Accreditation was rejected on review and cannot be re-established by self-certification.');
    err.code = 'KYC_REJECTED_STANDS';
    jest.spyOn(kycService, 'submitSelfCertification').mockRejectedValue(err);

    const req = {
      user: { userId: 'INV-X', role: 'investor', companyId: 'founder-co' },
      body: { investorType: 'individual', legalName: 'QA', attestationAgreed: true },
    };
    const res = mockRes();
    await kycController.submitSelfCertification(req, res);

    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('KYC_REJECTED_STANDS');
  });
});

// ---------------------------------------------------------------------------
// Part C — the model's new scan-free fast path (the resolve-by-id mechanism).
// ---------------------------------------------------------------------------

describe('#2219 findOne can resolve by server filter without the scan fallback', () => {
  process.env.SKIP_DB_SETUP = 'true';
  process.env.NODE_ENV = 'test';

  const { ZeroDBModel } = require('../../models/base/ZeroDBModel');

  const makeModel = (rows) => {
    const model = new ZeroDBModel('test_table', {});
    model._ensureInitialized = jest.fn(async () => {});
    model.find = jest.fn(async (query = {}, options = {}) => {
      const { limit = 100, skip = 0 } = options;
      // A filtered query returns matching rows (the fast path); an unfiltered
      // query is the scan fallback.
      if (Object.keys(query).length > 0) {
        return rows.filter((r) => Object.entries(query).every(([k, v]) => r[k] === v))
          .slice(0, limit);
      }
      return rows.slice(skip, skip + limit);
    });
    return model;
  };

  const row = (i) => ({ _id: `id-${i}`, investorId: `INV-${i}`, _type: 'investor' });

  it('returns the server-filter match and issues NO unfiltered scan', async () => {
    const model = makeModel(Array.from({ length: 50 }, (_, i) => row(i)));

    const found = await model.findOne({ investorId: 'INV-7', _type: 'investor' }, { skipClientScanFallback: true });

    expect(found._id).toBe('id-7');
    // Exactly one call — the filtered probe. No unfiltered scan page.
    const unfiltered = model.find.mock.calls.filter(([q]) => Object.keys(q).length === 0);
    expect(unfiltered).toHaveLength(0);
  });

  it('returns null WITHOUT scanning when the server filter finds nothing', async () => {
    // The whole fix: a genuinely-or-unconfirmably absent row costs one request,
    // never a 10,000-row walk — so it can never go inconclusive.
    const model = makeModel(Array.from({ length: 50 }, (_, i) => row(i)));

    const found = await model.findOne(
      { investorId: 'INV-DOES-NOT-EXIST', _type: 'investor' },
      { skipClientScanFallback: true },
    );

    expect(found).toBeNull();
    const unfiltered = model.find.mock.calls.filter(([q]) => Object.keys(q).length === 0);
    expect(unfiltered).toHaveLength(0);
  });

  it('without the option, the scan fallback still runs (default unchanged)', async () => {
    const model = makeModel(Array.from({ length: 50 }, (_, i) => row(i)));

    // No matching row AND no opt-out: the fallback scan is expected to run.
    await model.findOne({ investorId: 'INV-NONE', _type: 'investor' });

    const unfiltered = model.find.mock.calls.filter(([q]) => Object.keys(q).length === 0);
    expect(unfiltered.length).toBeGreaterThan(0);
  });
});
