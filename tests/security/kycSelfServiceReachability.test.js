'use strict';

/**
 * Issue #1609 — a self-registered investor must be able to complete KYC, and
 * the relaxation that allows it must not become a cross-tenant hole.
 *
 * ## The bug
 *
 * `POST /kyc/self-certify` and `POST /kyc/documents` both returned 403
 * "Company association required to perform this action" for every real
 * investor account. Confirmed against production, not inferred:
 *
 *   - self-registration is the only route to an investor account, and per #851
 *     it deliberately grants `role: investor` with `companyId: null`;
 *   - the global company-scope gate blocks every non-GET from a caller with no
 *     companyId (reads worked, which is why the KYC screen loaded and then
 *     could not accept a submission);
 *   - supplying companyId in the body got past that gate and was then
 *     discarded by `resolveTargetCompanyId`, which per #1018 honours a
 *     client-supplied company for admin-tier callers only — so the handler
 *     answered 400 "companyId is required".
 *
 * Both #851 and #1018 are correct. There was simply no flow by which an
 * investor acquired a company before KYC demanded one.
 *
 * ## Why relaxing the company requirement is NOT a weakening
 *
 * Company membership was never the control on this path. Three independent
 * pieces of the existing system already treat accreditation as a property of a
 * PERSON, scoped to a company only optionally:
 *
 *   - `KYCVerification` stores companyId with no required flag or validation,
 *     unlike investorId which every read re-compares exactly;
 *   - `checkAccreditationStatus(investorId, companyId = null)` filters on
 *     company only when one is given — `if (companyId && ...)`;
 *   - `requireAccreditation`, the middleware actually gating SAFE creation and
 *     SPV invites, calls it with NO company argument at all.
 *
 * The write path was the only place treating company as mandatory. The real
 * control is `selfOnly`: the caller proving from their JWT that they are the
 * investor being certified.
 *
 * ## What these tests are mostly about
 *
 * Self-certification writes `status: 'approved'` — it AUTO-APPROVES, and that
 * record is what `requireAccreditation` reads to permit money movement. So the
 * dangerous shape is not "an investor certifies themselves"; it is "someone
 * certifies somebody else, or certifies into a company that never approved
 * them". The majority of the cases below attack exactly that.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const kycController = require('../../controllers/kycController');
const kycService = require('../../services/kycVerificationService');

/** A minimal res double that records what the handler answered. */
function mockRes() {
  const res = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  return res;
}

const SELF_CERT_BODY = {
  investorType: 'income',
  legalName: 'QA Probe',
  attestationAgreed: true,
  attestations: ['income_over_200k'],
};

afterEach(() => jest.restoreAllMocks());

describe('#1609 a companyless investor can self-certify', () => {
  it('reaches the service with a null company instead of answering 400', async () => {
    const spy = jest.spyOn(kycService, 'submitSelfCertification')
      .mockResolvedValue({ verificationId: 'kyc_1', status: 'approved' });

    const req = {
      user: { userId: 'INV-SELF-1', role: 'investor', companyId: null },
      body: { ...SELF_CERT_BODY },
    };
    const res = mockRes();
    await kycController.submitSelfCertification(req, res);

    expect(res.statusCode).toBe(201);
    const [investorId, companyId, , options] = spy.mock.calls[0];
    expect(investorId).toBe('INV-SELF-1');
    expect(companyId).toBeNull();
    // The flag that authorises the relaxation.
    expect(options).toEqual({ selfOnly: true });
  });

  it('can submit documents too', async () => {
    const spy = jest.spyOn(kycService, 'submitDocumentVerification')
      .mockResolvedValue({ verificationId: 'kyc_2', status: 'submitted' });

    const req = {
      user: { userId: 'INV-SELF-1', role: 'investor', companyId: null },
      body: { documents: [{ documentType: 'w2', url: 'https://x.test/a.pdf' }] },
    };
    const res = mockRes();
    await kycController.submitDocuments(req, res);

    expect(res.statusCode).toBe(201);
    const [, companyId, , , options] = spy.mock.calls[0];
    expect(companyId).toBeNull();
    expect(options).toEqual({ selfOnly: true });
  });

  it('still answers 400 when a companyless caller certifies SOMEONE ELSE', async () => {
    /**
     * THE CASE THAT MUST NOT REGRESS. A self-certification auto-approves, and
     * `requireAccreditation` reads that record to permit SAFE/SPV money paths.
     * If a companyless caller could name an arbitrary investorId, any
     * self-registered account could accredit a stranger.
     */
    const spy = jest.spyOn(kycService, 'submitSelfCertification').mockResolvedValue({});

    const req = {
      user: { userId: 'INV-SELF-1', role: 'investor', companyId: null },
      body: { ...SELF_CERT_BODY, investorId: 'INV-SOMEONE-ELSE' },
    };
    const res = mockRes();
    await kycController.submitSelfCertification(req, res);

    expect(res.statusCode).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it('the same refusal applies to documents', async () => {
    const spy = jest.spyOn(kycService, 'submitDocumentVerification').mockResolvedValue({});
    const req = {
      user: { userId: 'INV-SELF-1', role: 'investor', companyId: null },
      body: { investorId: 'INV-OTHER', documents: [{ documentType: 'w2' }] },
    };
    const res = mockRes();
    await kycController.submitDocuments(req, res);

    expect(res.statusCode).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it('selfOnly is NEVER taken from the request body', async () => {
    // The flag is the whole authorisation. If a caller could set it, naming a
    // foreign investorId would be enough to accredit them.
    const spy = jest.spyOn(kycService, 'submitSelfCertification').mockResolvedValue({});

    const req = {
      user: { userId: 'INV-SELF-1', role: 'investor', companyId: null },
      body: { ...SELF_CERT_BODY, investorId: 'INV-VICTIM', selfOnly: true },
    };
    const res = mockRes();
    await kycController.submitSelfCertification(req, res);

    expect(res.statusCode).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it('a company-side caller certifying someone else still resolves a company', async () => {
    // The relaxation is scoped to self-service; the ordinary path is untouched.
    const spy = jest.spyOn(kycService, 'submitSelfCertification')
      .mockResolvedValue({ verificationId: 'kyc_3' });

    const req = {
      user: { userId: 'USER-FOUNDER', role: 'founder', companyId: 'COMP-A' },
      body: { ...SELF_CERT_BODY, investorId: 'INV-IN-COMP-A' },
    };
    const res = mockRes();
    await kycController.submitSelfCertification(req, res);

    expect(res.statusCode).toBe(201);
    const [, companyId, , options] = spy.mock.calls[0];
    expect(companyId).toBe('COMP-A');
    expect(options).toEqual({ selfOnly: false });
  });

  it('a companyless FOUNDER cannot certify anyone but themselves', async () => {
    // selfOnly is about identity, not role — a scopeless founder token (#1007)
    // gets no more latitude here than an investor.
    const spy = jest.spyOn(kycService, 'submitSelfCertification').mockResolvedValue({});
    const req = {
      user: { userId: 'USER-F', role: 'founder', companyId: null },
      body: { ...SELF_CERT_BODY, investorId: 'INV-ELSEWHERE' },
    };
    const res = mockRes();
    await kycController.submitSelfCertification(req, res);

    expect(res.statusCode).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('#1609 the service guard relaxes ONLY for selfOnly', () => {
  /**
   * The controller is one layer; `assertInvestorInCompany` is the other, and it
   * is reachable from anywhere the service is called. Tested directly so the
   * guarantee does not depend on the controller being the only caller.
   */
  const Investor = require('../../models/Investor');

  it('throws without a company when selfOnly is absent', async () => {
    await expect(
      kycService.submitSelfCertification('INV-X', null, SELF_CERT_BODY),
    ).rejects.toThrow(/companyId is required/);
  });

  it('throws without a company when selfOnly is explicitly false', async () => {
    await expect(
      kycService.submitSelfCertification('INV-X', null, SELF_CERT_BODY, { selfOnly: false }),
    ).rejects.toThrow(/companyId is required/);
  });

  it('requires selfOnly to be exactly true, not merely truthy', async () => {
    // `=== true` rather than a truthiness check, so a stray string or 1 that
    // reached here from somewhere unexpected does not authorise the write.
    for (const sneaky of ['true', 1, {}, [], 'yes']) {
      await expect(
        kycService.submitSelfCertification('INV-X', null, SELF_CERT_BODY, { selfOnly: sneaky }),
      ).rejects.toThrow(/companyId is required/);
    }
  });

  it('still enforces company membership when a company IS given, even with selfOnly', async () => {
    /**
     * selfOnly must not become a general bypass. A caller who supplies a
     * company is claiming a tenant, and the investor-belongs-to-it check still
     * applies — otherwise an investor could self-certify INTO a company that
     * never approved them, and `checkAccreditationStatus(id, thatCompany)`
     * would then answer accredited for it.
     */
    jest.spyOn(Investor, 'findOne').mockResolvedValue({
      investorId: 'INV-X', companyId: 'COMP-REAL',
    });

    await expect(
      kycService.submitSelfCertification('INV-X', 'COMP-FOREIGN', SELF_CERT_BODY, { selfOnly: true }),
    ).rejects.toThrow(/Investor not found/);
  });

  it('a substring-similar company is refused (#979)', async () => {
    // ZeroDB substring-matches string fields, so equality is asserted not
    // trusted. 'ainative-studio' must not satisfy 'ainative-studio-team'.
    jest.spyOn(Investor, 'findOne').mockResolvedValue({
      investorId: 'INV-X', companyId: 'ainative-studio-team',
    });

    await expect(
      kycService.submitSelfCertification('INV-X', 'ainative-studio', SELF_CERT_BODY, { selfOnly: true }),
    ).rejects.toThrow(/Investor not found/);
  });

  it('still refuses with no investorId at all, selfOnly or not', async () => {
    await expect(
      kycService.submitSelfCertification(null, null, SELF_CERT_BODY, { selfOnly: true }),
    ).rejects.toThrow(/investorId is required/);
  });

  it('a null-company self-certification does NOT accredit inside a company', async () => {
    /**
     * The consequence I most wanted checked, stated as a behavioural claim
     * about the READ path rather than about my change.
     *
     * `checkAccreditationStatus(investorId, companyId)` filters
     * `if (companyId && row.companyId !== companyId) return false`. A record
     * written with companyId null therefore fails that comparison for ANY
     * named company — so a self-certified investor is accredited when asked
     * unscoped (which is what requireAccreditation does) and NOT accredited
     * when asked about a specific tenant.
     *
     * That is the correct semantic and it falls out of the existing code, but
     * it is asserted here because my change is what makes null-company records
     * exist in the first place.
     */
    const KYCVerification = require('../../models/KYCVerification');
    jest.spyOn(Investor, 'findOne').mockResolvedValue(null);
    jest.spyOn(KYCVerification, 'find').mockResolvedValue([{
      investorId: 'INV-SELF-1',
      companyId: null,
      status: 'approved',
      verificationId: 'kyc_self',
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    }]);

    const unscoped = await kycService.checkAccreditationStatus('INV-SELF-1');
    expect(unscoped.isAccredited).toBe(true);

    const scoped = await kycService.checkAccreditationStatus('INV-SELF-1', 'COMP-SOMEONE');
    expect(scoped.isAccredited).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The behavioural half. Everything above exercises the controller and service
// directly; this boots the real app, which is the only thing that can see the
// GLOBAL company-scope gate — the layer that produced the original 403 before
// either of those was reached.
// ---------------------------------------------------------------------------

describe('#1609 the real app serves the KYC self-service routes', () => {
  let app;
  let request;
  let jwt;
  const SECRET = 'kyc-reachability-test-secret-at-least-32-chars';

  beforeAll(() => {
    jest.resetModules();
    process.env.SKIP_DB_SETUP = 'true';
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = SECRET;
    process.env.ENCRYPTION_KEY = '0123456789abcdef'.repeat(4);

    jwt = require('jsonwebtoken');
    request = require('supertest');

    /**
     * `authenticateToken` re-validates the bearer against the user store, which
     * is unreachable in a unit environment and answers 503 — masking the gate
     * verdict this test exists to read. Only that lookup is stubbed; every gate
     * under test still runs for real.
     */
    const User = require('../../models/User');
    User.findOne = jest.fn(async (q) => ({
      userId: (q && q.userId) || 'INV-SELF-1',
      email: 'i@x.test', role: 'investor', companyId: null, status: 'active',
    }));
    User.findById = jest.fn(async (id) => ({
      userId: id, email: 'i@x.test', role: 'investor', companyId: null, status: 'active',
    }));

    // The service is stubbed so the assertions are about the GATES, not ZeroDB.
    const svc = require('../../services/kycVerificationService');
    svc.submitSelfCertification = jest.fn(async (i, c, d, o) =>
      ({ verificationId: 'kyc_e2e', status: 'approved', investorId: i, companyId: c, _opts: o }));
    svc.submitDocumentVerification = jest.fn(async (i, c, d, t, o) =>
      ({ verificationId: 'kyc_e2e2', status: 'submitted', companyId: c, _opts: o }));

    app = require('../../app.js');
  });

  const investorToken = () => jwt.sign(
    { userId: 'INV-SELF-1', email: 'i@x.test', role: 'investor', companyId: null },
    SECRET, { expiresIn: '1h' },
  );

  it('POST /kyc/self-certify is no longer 403 for a companyless investor', async () => {
    const res = await request(app)
      .post('/api/v1/kyc/self-certify')
      .set('Authorization', `Bearer ${investorToken()}`)
      .send({ investorType: 'income', legalName: 'QA', attestationAgreed: true });

    // Was: 403 "Company association required to perform this action".
    expect(res.status).toBe(201);
    expect(res.body.data.companyId).toBeNull();
    expect(res.body.data._opts).toEqual({ selfOnly: true });
  });

  it('POST /kyc/documents likewise', async () => {
    const res = await request(app)
      .post('/api/v1/kyc/documents')
      .set('Authorization', `Bearer ${investorToken()}`)
      .send({ documents: [{ documentType: 'w2' }] });

    expect(res.status).toBe(201);
    expect(res.body.data._opts).toEqual({ selfOnly: true });
  });

  it('certifying SOMEONE ELSE is still refused through the real stack', async () => {
    const res = await request(app)
      .post('/api/v1/kyc/self-certify')
      .set('Authorization', `Bearer ${investorToken()}`)
      .send({ investorId: 'INV-VICTIM', investorType: 'income', legalName: 'QA', attestationAgreed: true });

    expect(res.status).toBe(400);
  });

  it('the admin review endpoints are NOT exempted', async () => {
    // The prefix trap: listing '/kyc' would have taken these out of company
    // scoping, and they decide whose accreditation is approved.
    for (const path of ['/api/v1/kyc/pending', '/api/v1/kyc/audit-log']) {
      const res = await request(app).get(path).set('Authorization', `Bearer ${investorToken()}`);
      expect({ path, status: res.status }).toEqual({ path, status: 403 });
    }
  });

  it('an unauthenticated self-certify is still rejected', async () => {
    // Scope-exempt is not auth-exempt. These routes are absent from
    // UNAUTHENTICATED_PATHS and must stay that way.
    const res = await request(app)
      .post('/api/v1/kyc/self-certify')
      .send({ investorType: 'income', legalName: 'QA', attestationAgreed: true });

    expect([401, 403]).toContain(res.status);
  });
});

// ---------------------------------------------------------------------------
// Issue #1609, second round: two defects the LIVE verification found, which no
// amount of unit testing would have surfaced because both need a real
// self-registered investor (one with no Investor row) to exist.
// ---------------------------------------------------------------------------

describe('#1609 the denormalized Investor write must not fail the certification', () => {
  const Investor = require('../../models/Investor');
  const KYCVerification = require('../../models/KYCVerification');
  const KYCAuditLog = require('../../models/KYCAuditLog');

  beforeEach(() => {
    jest.spyOn(KYCVerification, 'create').mockImplementation(async (d) => ({ ...d }));
    jest.spyOn(KYCVerification, 'find').mockResolvedValue([]);
    jest.spyOn(KYCAuditLog, 'create').mockResolvedValue({});
    jest.spyOn(Investor, 'findOne').mockResolvedValue(null);
  });

  it('succeeds when the investor has NO Investor row', async () => {
    /**
     * THE LIVE FAILURE. A self-registered investor has no Investor row — that
     * record is created when a company adds them to a cap table — so this
     * denormalization write had nothing to update and threw. Unreachable
     * before the gate fix; the first real self-certification in production hit
     * it immediately, as a bare 500 with the verification ALREADY WRITTEN.
     */
    jest.spyOn(Investor, 'updateByInvestorId').mockRejectedValue(
      Object.assign(new Error('Request failed with status code 401'), { isAxiosError: true }),
    );

    const result = await kycService.submitSelfCertification(
      'INV-NOROW', null, SELF_CERT_BODY, { selfOnly: true },
    );

    expect(result.status).toBe('approved');
    expect(result.verificationId).toMatch(/^kyc_/);
  });

  it('still performs the update when the row DOES exist', async () => {
    // Best-effort must not mean skipped — a cap-table badge reads these fields.
    const spy = jest.spyOn(Investor, 'updateByInvestorId').mockResolvedValue({});

    await kycService.submitSelfCertification('INV-HASROW', 'COMP-A', SELF_CERT_BODY, { selfOnly: false });

    expect(spy).toHaveBeenCalledWith('INV-HASROW', expect.objectContaining({
      accreditedInvestor: true,
      accreditationMethod: 'income',
    }));
  });

  it('the verification is written BEFORE the best-effort update', async () => {
    /**
     * Ordering is why the bug was damaging rather than merely noisy: a throw
     * after the create left an approved verification persisted while the
     * caller was told it failed, so the caller retried and minted another.
     * Eleven duplicates accumulated that way in production.
     */
    const order = [];
    KYCVerification.create.mockImplementation(async (d) => { order.push('create'); return { ...d }; });
    jest.spyOn(Investor, 'updateByInvestorId').mockImplementation(async () => { order.push('denorm'); });

    await kycService.submitSelfCertification('INV-ORDER', null, SELF_CERT_BODY, { selfOnly: true });

    expect(order).toEqual(['create', 'denorm']);
  });
});

describe('#1609 self-certification is idempotent', () => {
  const Investor = require('../../models/Investor');
  const KYCVerification = require('../../models/KYCVerification');
  const KYCAuditLog = require('../../models/KYCAuditLog');

  const liveRecord = (over = {}) => ({
    verificationId: 'kyc_existing',
    investorId: 'INV-DUP',
    companyId: null,
    verificationType: 'self_certification',
    status: 'approved',
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    ...over,
  });

  beforeEach(() => {
    jest.spyOn(KYCAuditLog, 'create').mockResolvedValue({});
    jest.spyOn(Investor, 'findOne').mockResolvedValue(null);
    jest.spyOn(Investor, 'updateByInvestorId').mockResolvedValue({});
  });

  it('a second call returns the existing record instead of minting another', async () => {
    /**
     * These records authorise money movement via `requireAccreditation`, and
     * `checkAccreditationStatus` resolves conflicts by taking the LATEST — so
     * a stack of duplicates means a later rejection or expiry can be masked by
     * whichever row sorts last.
     */
    jest.spyOn(KYCVerification, 'find').mockResolvedValue([liveRecord()]);
    const create = jest.spyOn(KYCVerification, 'create').mockResolvedValue({});

    const result = await kycService.submitSelfCertification(
      'INV-DUP', null, SELF_CERT_BODY, { selfOnly: true },
    );

    expect(result.verificationId).toBe('kyc_existing');
    expect(create).not.toHaveBeenCalled();
  });

  it('an EXPIRED record is not reused — re-certifying writes a fresh one', async () => {
    jest.spyOn(KYCVerification, 'find').mockResolvedValue([
      liveRecord({ expiresAt: new Date(Date.now() - 86400000).toISOString() }),
    ]);
    const create = jest.spyOn(KYCVerification, 'create').mockImplementation(async (d) => ({ ...d }));

    const result = await kycService.submitSelfCertification(
      'INV-DUP', null, SELF_CERT_BODY, { selfOnly: true },
    );

    expect(create).toHaveBeenCalled();
    expect(result.verificationId).not.toBe('kyc_existing');
  });

  it('a REJECTED record is not reused either', async () => {
    jest.spyOn(KYCVerification, 'find').mockResolvedValue([liveRecord({ status: 'rejected' })]);
    const create = jest.spyOn(KYCVerification, 'create').mockImplementation(async (d) => ({ ...d }));

    await kycService.submitSelfCertification('INV-DUP', null, SELF_CERT_BODY, { selfOnly: true });
    expect(create).toHaveBeenCalled();
  });

  it('another investor record is never reused, even on a substring-similar id (#979)', async () => {
    // ZeroDB substring-matches, so the filter alone would let 'INV-DUP' be
    // satisfied by a row for 'INV-DUP-2'.
    jest.spyOn(KYCVerification, 'find').mockResolvedValue([liveRecord({ investorId: 'INV-DUP-2' })]);
    const create = jest.spyOn(KYCVerification, 'create').mockImplementation(async (d) => ({ ...d }));

    await kycService.submitSelfCertification('INV-DUP', null, SELF_CERT_BODY, { selfOnly: true });
    expect(create).toHaveBeenCalled();
  });

  it('a record from a DIFFERENT company is not reused', async () => {
    // A certification under one company must not satisfy a request scoped to
    // another — the claim #879's docblock makes about reads.
    jest.spyOn(KYCVerification, 'find').mockResolvedValue([liveRecord({ companyId: 'COMP-OTHER' })]);
    const create = jest.spyOn(KYCVerification, 'create').mockImplementation(async (d) => ({ ...d }));

    await kycService.submitSelfCertification('INV-DUP', 'COMP-MINE', SELF_CERT_BODY, { selfOnly: false });
    expect(create).toHaveBeenCalled();
  });
});
