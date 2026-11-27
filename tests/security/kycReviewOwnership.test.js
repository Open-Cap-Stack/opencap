/**
 * Regression tests for issues #1047 and #1018.
 *
 * WHAT WAS WRONG, and the exploitability of each half, established by RUNNING
 * the real verifyCompanyAccess rather than reading it. I downgraded four issues
 * earlier today by reading that same middleware and was wrong, so the standard
 * here is a reproduction. Simulating a `founder` at COMP-ATTACKER (founder is on
 * the hasRole list for all three write routes; /kyc is NOT on either app.js
 * skip-list, so the global gate genuinely runs):
 *
 *   PATCH /kyc/review/VER-VICTIM { action:'approve' }                 -> 200  ← #1047, live
 *   PATCH /kyc/review/VER-VICTIM { action:'approve', companyId:'…' }   -> 403 at the gate
 *   POST  /kyc/self-certify      { investorId:'INV-VICTIM' }           -> 200  ← #1018, live
 *   POST  /kyc/self-certify      { investorId:'…', companyId:'…' }     -> 403 at the gate
 *   POST  /kyc/documents         { investorId:'INV-VICTIM' }           -> 200  ← #1018, live
 *
 * So #1047 is fully exploitable: a review body has no reason to carry a
 * companyId, so the gate takes its "no companyId in the request" branch, injects
 * the caller's own company into req.query (which the handler never reads) and
 * allows the call.
 *
 * And #1018 splits: its companyId override is ALREADY blocked by the gate (which
 * does read body.companyId), while its investorId override is not — the gate
 * only knows the key name `companyId` and cannot see a foreign investorId at
 * all. That is the same key-name asymmetry as #1001 and #1019's `companyIds`.
 * The issue title has the two the wrong way round; the investorId half is the
 * live bug.
 *
 * WHY THESE ARE WORSE THAN A READ LEAK. Both paths are compliance-integrity
 * writes against another company's investor:
 *
 *   - approveVerification writes `accreditedInvestor: true` plus a verified-date
 *     and expiry onto the victim's Investor record, and logs it to KYCAuditLog
 *     under the VICTIM's companyId with the attacker as reviewedBy. A false SEC
 *     Reg D accreditation attestation on someone else's cap table.
 *   - rejectVerification writes `accreditedInvestor: false`, blocking a real
 *     investor from participating in the victim's round.
 *   - submitSelfCertification AUTO-APPROVES for 506(b), so an unchecked
 *     investorId manufactures the same false attestation without needing review
 *     access at all.
 *
 * THE GUARDS LIVE IN THE SERVICE, not only the controller. approveVerification
 * and rejectVerification both write to the Investor record and the audit log, so
 * any other caller — a job, a script, a future controller — would bypass a
 * controller-only check. That is #973's lesson, where I closed an issue having
 * guarded the controller alone and it was correctly reopened.
 *
 * The READ handlers in this controller were already scoped by #850/#875/#878;
 * these three write paths are what those left behind. #965 swept the
 * `companyId ||` override pattern through the two read handlers of this file and
 * missed the two in the write handlers.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/KYCVerification', () => ({
  findOne: jest.fn(),
  find: jest.fn().mockResolvedValue([]),
  create: jest.fn((d) => Promise.resolve(d)),
  updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 })
}));

jest.mock('../../models/KYCAuditLog', () => ({
  create: jest.fn().mockResolvedValue({}),
  find: jest.fn().mockResolvedValue([])
}));

jest.mock('../../models/Investor', () => ({
  findOne: jest.fn(),
  updateByInvestorId: jest.fn().mockResolvedValue({})
}));

const service = require('../../services/kycVerificationService');
const KYCVerification = require('../../models/KYCVerification');
const KYCAuditLog = require('../../models/KYCAuditLog');
const Investor = require('../../models/Investor');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

const victimVerification = (overrides = {}) => ({
  verificationId: 'VER-VICTIM',
  investorId: 'INV-VICTIM',
  companyId: VICTIM,
  status: 'submitted',
  reviewNotes: [],
  ...overrides
});

describe('kycVerificationService review guards are company-scoped (#1047)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    KYCVerification.findOne.mockResolvedValue(victimVerification());
    KYCVerification.updateOne.mockResolvedValue({ matchedCount: 1 });
    Investor.updateByInvestorId.mockResolvedValue({});
    KYCAuditLog.create.mockResolvedValue({});
  });

  describe('approveVerification', () => {
    it("refuses to approve another company's verification", async () => {
      await expect(
        service.approveVerification('VER-VICTIM', 'reviewer-1', 'looks fine', OWN)
      ).rejects.toThrow('Verification not found');
    });

    it('does not write the accreditation, the Investor record, or the audit log', async () => {
      // A thrown error alone would not prove the writes were prevented. These
      // three are the actual damage: a false SEC Reg D attestation on the
      // victim's investor, and an audit entry under the victim's company.
      await expect(
        service.approveVerification('VER-VICTIM', 'reviewer-1', 'x', OWN)
      ).rejects.toThrow('Verification not found');

      expect(KYCVerification.updateOne).not.toHaveBeenCalled();
      expect(Investor.updateByInvestorId).not.toHaveBeenCalled();
      expect(KYCAuditLog.create).not.toHaveBeenCalled();
    });

    it("approves the reviewer's own company's verification", async () => {
      KYCVerification.findOne.mockResolvedValue(
        victimVerification({ verificationId: 'VER-OWN', companyId: OWN })
      );

      await service.approveVerification('VER-OWN', 'reviewer-1', 'ok', OWN);

      expect(KYCVerification.updateOne).toHaveBeenCalled();
      expect(Investor.updateByInvestorId).toHaveBeenCalled();
    });

    it('still allows a platform reviewer (null company) to approve across companies', async () => {
      // Narrowing access is the goal; breaking platform administration is not.
      await service.approveVerification('VER-VICTIM', 'reviewer-1', 'ok', null);

      expect(KYCVerification.updateOne).toHaveBeenCalled();
    });

    it('defaults to platform behaviour when no company is passed at all', async () => {
      // Back-compat for existing callers. The controller never relies on this —
      // it passes an explicit value or refuses — but an internal caller that
      // has not been updated must not start silently failing.
      await service.approveVerification('VER-VICTIM', 'reviewer-1', 'ok');

      expect(KYCVerification.updateOne).toHaveBeenCalled();
    });

    it('answers not-found rather than forbidden, so ids cannot be enumerated', async () => {
      // A distinguishable "forbidden" would confirm the verification exists at
      // another tenant.
      KYCVerification.findOne.mockResolvedValue(victimVerification());
      const foreign = await service
        .approveVerification('VER-VICTIM', 'r', 'x', OWN)
        .catch((e) => e.message);

      KYCVerification.findOne.mockResolvedValue(null);
      const missing = await service
        .approveVerification('VER-NOSUCH', 'r', 'x', OWN)
        .catch((e) => e.message);

      expect(foreign).toBe(missing);
    });

    it('still reports an already-approved verification within the own company', async () => {
      // The scope check must not mask the ordinary business-rule error.
      KYCVerification.findOne.mockResolvedValue(
        victimVerification({ companyId: OWN, status: 'approved' })
      );

      await expect(
        service.approveVerification('VER-OWN', 'r', 'x', OWN)
      ).rejects.toThrow('already approved');
    });

    it('does not leak the already-approved state for a FOREIGN verification', async () => {
      // Reporting "already approved" across tenants would disclose the status
      // of another company's record.
      KYCVerification.findOne.mockResolvedValue(
        victimVerification({ status: 'approved' })
      );

      await expect(
        service.approveVerification('VER-VICTIM', 'r', 'x', OWN)
      ).rejects.toThrow('Verification not found');
    });
  });

  describe('rejectVerification', () => {
    it("refuses to reject another company's verification", async () => {
      await expect(
        service.rejectVerification('VER-VICTIM', 'reviewer-1', 'bad docs', OWN)
      ).rejects.toThrow('Verification not found');
    });

    it('does not mark the victim un-accredited or write their audit log', async () => {
      // Rejecting is the denial-of-service half: it blocks a legitimate
      // investor from participating in the victim company's round.
      await expect(
        service.rejectVerification('VER-VICTIM', 'reviewer-1', 'bad', OWN)
      ).rejects.toThrow('Verification not found');

      expect(KYCVerification.updateOne).not.toHaveBeenCalled();
      expect(Investor.updateByInvestorId).not.toHaveBeenCalled();
      expect(KYCAuditLog.create).not.toHaveBeenCalled();
    });

    it("rejects the reviewer's own company's verification", async () => {
      KYCVerification.findOne.mockResolvedValue(
        victimVerification({ verificationId: 'VER-OWN', companyId: OWN })
      );

      await service.rejectVerification('VER-OWN', 'r', 'insufficient', OWN);

      expect(KYCVerification.updateOne).toHaveBeenCalled();
      expect(Investor.updateByInvestorId).toHaveBeenCalledWith('INV-VICTIM', {
        accreditedInvestor: false
      });
    });

    it('still allows a platform reviewer to reject across companies', async () => {
      await service.rejectVerification('VER-VICTIM', 'r', 'reason', null);

      expect(KYCVerification.updateOne).toHaveBeenCalled();
    });
  });

  describe('loadReviewableVerification, exported so there is one comparison', () => {
    it('enforces EXACT equality, not ZeroDB substring matching', async () => {
      // #875: ZeroDB substring-matches string fields, so 'ainative-studio' also
      // matched 'ainative-studio-team' rows. A prefix must not satisfy the
      // check.
      KYCVerification.findOne.mockResolvedValue(
        victimVerification({ companyId: 'ainative-studio-team' })
      );

      await expect(
        service.loadReviewableVerification('VER-X', 'ainative-studio')
      ).rejects.toThrow('Verification not found');
    });

    it('denies a verification whose companyId is absent entirely', async () => {
      // #970: tenancy that cannot be established is denied, not assumed. The
      // earlier reasoning that such rows "belong to no tenant" was disproved in
      // production, where 19 real data rooms carried tenancy under a different
      // field name while being universally readable.
      KYCVerification.findOne.mockResolvedValue(
        victimVerification({ companyId: undefined })
      );

      await expect(
        service.loadReviewableVerification('VER-X', OWN)
      ).rejects.toThrow('Verification not found');
    });
  });
});

describe('kycVerificationService submission guards (#1018)', () => {
  const certData = {
    investorType: 'individual',
    legalName: 'A Person',
    attestationAgreed: true,
    attestations: []
  };

  beforeEach(() => {
    jest.clearAllMocks();
    KYCVerification.create.mockImplementation((d) => Promise.resolve(d));
    Investor.updateByInvestorId.mockResolvedValue({});
    KYCAuditLog.create.mockResolvedValue({});
  });

  it("refuses a self-certification naming another company's investor", async () => {
    Investor.findOne.mockResolvedValue({ investorId: 'INV-VICTIM', companyId: VICTIM });

    await expect(
      service.submitSelfCertification('INV-VICTIM', OWN, certData)
    ).rejects.toThrow('Investor not found');
  });

  it('does not create the verification or flip accreditedInvestor on the victim', async () => {
    // Self-certification AUTO-APPROVES for 506(b), so without this the attacker
    // never needs review access — the submission alone writes
    // `accreditedInvestor: true` onto another company's investor.
    Investor.findOne.mockResolvedValue({ investorId: 'INV-VICTIM', companyId: VICTIM });

    await expect(
      service.submitSelfCertification('INV-VICTIM', OWN, certData)
    ).rejects.toThrow('Investor not found');

    expect(KYCVerification.create).not.toHaveBeenCalled();
    expect(Investor.updateByInvestorId).not.toHaveBeenCalled();
    expect(KYCAuditLog.create).not.toHaveBeenCalled();
  });

  it("refuses a document submission naming another company's investor", async () => {
    Investor.findOne.mockResolvedValue({ investorId: 'INV-VICTIM', companyId: VICTIM });

    await expect(
      service.submitDocumentVerification('INV-VICTIM', OWN, [{ name: 'd', url: 'u', type: 't' }])
    ).rejects.toThrow('Investor not found');

    expect(KYCVerification.create).not.toHaveBeenCalled();
  });

  it("accepts a submission for an investor in the caller's own company", async () => {
    Investor.findOne.mockResolvedValue({ investorId: 'INV-OWN', companyId: OWN });

    const v = await service.submitSelfCertification('INV-OWN', OWN, certData);

    expect(v.companyId).toBe(OWN);
    expect(KYCVerification.create).toHaveBeenCalled();
  });

  it('allows a first-time submission for an investor with no record yet', async () => {
    // KYC is legitimately submitted for prospective investors before an
    // Investor row exists; the company then comes from the caller's own JWT,
    // since the controller no longer honours a client-supplied one. Blocking
    // this would break first-time self-certification — the check must close the
    // hole without breaking the ordinary path.
    Investor.findOne.mockResolvedValue(null);

    const v = await service.submitSelfCertification('INV-NEW', OWN, certData);

    expect(v.companyId).toBe(OWN);
    expect(KYCVerification.create).toHaveBeenCalled();
  });

  it('refuses an investor whose record carries no companyId', async () => {
    // #970 again: do not assume tenancy that cannot be established. Distinct
    // from the no-record case above, which is a legitimate new investor.
    Investor.findOne.mockResolvedValue({ investorId: 'INV-X' });

    await expect(
      service.submitSelfCertification('INV-X', OWN, certData)
    ).rejects.toThrow('Investor not found');
  });

  it('enforces exact equality rather than ZeroDB substring matching', async () => {
    Investor.findOne.mockResolvedValue({ investorId: 'INV-X', companyId: 'ainative-studio-team' });

    await expect(
      service.assertInvestorInCompany('INV-X', 'ainative-studio')
    ).rejects.toThrow('Investor not found');
  });

  it('a foreign investor and a missing one are indistinguishable', async () => {
    Investor.findOne.mockResolvedValue({ investorId: 'INV-VICTIM', companyId: VICTIM });
    const foreign = await service.assertInvestorInCompany('INV-VICTIM', OWN).catch((e) => e.message);

    Investor.findOne.mockResolvedValue({ investorId: 'INV-Y', companyId: 'COMP-OTHER' });
    const other = await service.assertInvestorInCompany('INV-Y', OWN).catch((e) => e.message);

    expect(foreign).toBe(other);
  });

  it('refuses outright when no company is resolved', async () => {
    await expect(service.assertInvestorInCompany('INV-X', null)).rejects.toThrow(
      'companyId is required'
    );
    expect(Investor.findOne).not.toHaveBeenCalled();
  });
});

describe('kycController.reviewVerification passes and refuses scope (#1047)', () => {
  let controller;
  let svc;

  beforeAll(() => {
    jest.resetModules();
    svc = {
      approveVerification: jest.fn().mockResolvedValue({ status: 'approved' }),
      rejectVerification: jest.fn().mockResolvedValue({ status: 'rejected' }),
      submitSelfCertification: jest.fn().mockResolvedValue({}),
      submitDocumentVerification: jest.fn().mockResolvedValue({}),
      checkAccreditationStatus: jest.fn().mockResolvedValue({})
    };
    jest.doMock('../../services/kycVerificationService', () => svc);
    controller = require('../../controllers/kycController');
  });

  afterAll(() => jest.resetModules());

  const makeRes = () => ({
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis()
  });

  const req = (role, companyId, body = { action: 'approve' }) => ({
    params: { verificationId: 'VER-1' },
    body,
    query: {},
    user: companyId ? { userId: 'u', id: 'u', role, companyId } : { userId: 'u', id: 'u', role }
  });

  beforeEach(() => jest.clearAllMocks());

  // `admin` is included deliberately, and the comment here previously CLAIMED
  // it was while the array omitted it — the exact prose/code mismatch #984
  // warns about, in my own test. Corrected, and worth stating rather than
  // quietly fixing: an assertion that a comment says exists and does not is
  // worse than no assertion, because it reads as covered.
  //
  // #1007/#1008 has now landed (d29647d), confining `admin` to its own
  // company; only super_admin crosses. `resolveReviewerCompanyId` asks
  // `isCompanyScopeSatisfied` rather than re-testing the role, so that
  // narrowing reached this controller with NO edit to the production code —
  // these expectations are the only thing that moved.
  it.each(['admin', 'founder', 'manager', 'accountant', 'service_provider'])(
    'pins a %s to their own company',
    async (role) => {
      await controller.reviewVerification(req(role, OWN), makeRes());

      expect(svc.approveVerification).toHaveBeenCalledWith('VER-1', 'u', undefined, OWN);
    }
  );

  it("refuses an admin with no company of their own, post-#1007", async () => {
    // The taxDocumentController/SPV.js trap the other agent hit: narrowing a
    // role out of the platform tier removes the path it was relying on. An
    // admin that previously passed null (platform-wide) must now be REFUSED
    // when it has no company, not fall through to a comparison against
    // undefined, which the service would read as "platform reviewer".
    const res = makeRes();
    await controller.reviewVerification(req('admin', null), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(svc.approveVerification).not.toHaveBeenCalled();
  });

  it.each(['super_admin', 'superadmin'])('passes null for a platform reviewer %s', async (role) => {
    await controller.reviewVerification(req(role, null), makeRes());

    expect(svc.approveVerification).toHaveBeenCalledWith('VER-1', 'u', undefined, null);
  });

  it('treats an upper-case SUPER_ADMIN as platform tier', async () => {
    // Roles come from a DB record, not a validated enum. The shared helper's
    // membership test was case-SENSITIVE until #1007 added isPlatformRole, so
    // a stored 'SUPER_ADMIN' would have been denied platform scope — a
    // privilege REMOVAL rather than an escalation, which is why it would have
    // shown up as a confusing support ticket rather than a breach.
    await controller.reviewVerification(req('SUPER_ADMIN', null), makeRes());

    expect(svc.approveVerification).toHaveBeenCalledWith('VER-1', 'u', undefined, null);
  });

  it('tracks the shared middleware for the admin role rather than deciding locally', () => {
    // Asserts the DELEGATION, not the outcome: the controller must not carry its
    // own copy of the admin rule. #984 found eight files with stale inline
    // copies of this comparison, several with the corrected comment pasted above
    // a stale conditional — worse than no comment at all.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'kycController.js'),
      'utf8'
    );

    const fnStart = src.indexOf('function resolveReviewerCompanyId');
    expect(fnStart).toBeGreaterThan(-1);
    const fnBody = src.slice(fnStart, src.indexOf('\n}', fnStart));

    // Either shared predicate satisfies the delegation requirement. The point
    // is that the decision is NOT made here, not which helper is used —
    // pinning one name made this test fail when I switched from the
    // isCompanyScopeSatisfied probe to isPlatformRole, which was a strict
    // improvement. A structural test should constrain the property it cares
    // about and nothing more, or it taxes exactly the refactors it should allow.
    expect(fnBody).toMatch(/isPlatformRole|isCompanyScopeSatisfied/);

    // The property that actually matters: no local role literals in here, so a
    // central narrowing cannot be silently bypassed.
    expect(fnBody).not.toMatch(/'admin'|"admin"|super_admin|superadmin/);
  });

  it('refuses a company-side caller with no company rather than passing undefined', async () => {
    // #1030: pinning the company and refusing a falsy company are two separate
    // requirements. `undefined` reaching the service means "platform reviewer"
    // there, so the guard would silently not happen — exactly the gap found in
    // my own earlier fixes.
    const res = makeRes();
    await controller.reviewVerification(req('founder', null), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(svc.approveVerification).not.toHaveBeenCalled();
  });

  it('passes scope on the reject path too', async () => {
    await controller.reviewVerification(
      req('founder', OWN, { action: 'reject', reason: 'bad docs' }),
      makeRes()
    );

    expect(svc.rejectVerification).toHaveBeenCalledWith('VER-1', 'u', 'bad docs', OWN);
  });

  it('refuses a scopeless caller on the reject path as well', async () => {
    const res = makeRes();
    await controller.reviewVerification(
      req('founder', null, { action: 'reject', reason: 'bad' }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(svc.rejectVerification).not.toHaveBeenCalled();
  });

  it('still answers 400 for a malformed action, not 403', async () => {
    // Validation must run before the scope check, so a bad request is reported
    // as a bad request. Ordering a scope refusal first broke legitimate SPV
    // creation earlier in this sweep, and it also makes genuine 400s look like
    // authorization failures to the client.
    const res = makeRes();
    await controller.reviewVerification(req('founder', null, { action: 'nonsense' }), res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('still answers 400 for a missing verificationId', async () => {
    const res = makeRes();
    await controller.reviewVerification(
      { params: {}, body: { action: 'approve' }, query: {}, user: { userId: 'u', role: 'founder' } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it("maps the service's not-found to a 404", async () => {
    // So a cross-tenant attempt surfaces as 404, matching the anti-enumeration
    // intent of the service message.
    svc.approveVerification.mockRejectedValueOnce(new Error('Verification not found'));

    const res = makeRes();
    await controller.reviewVerification(req('founder', OWN), res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('kycController submission handlers drop the client companyId (#1018)', () => {
  let controller;
  let svc;

  beforeAll(() => {
    jest.resetModules();
    svc = {
      submitSelfCertification: jest.fn().mockResolvedValue({}),
      submitDocumentVerification: jest.fn().mockResolvedValue({}),
      approveVerification: jest.fn().mockResolvedValue({}),
      rejectVerification: jest.fn().mockResolvedValue({}),
      checkAccreditationStatus: jest.fn().mockResolvedValue({})
    };
    jest.doMock('../../services/kycVerificationService', () => svc);
    controller = require('../../controllers/kycController');
  });

  afterAll(() => jest.resetModules());

  const makeRes = () => ({
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis()
  });

  beforeEach(() => jest.clearAllMocks());

  const body = {
    investorId: 'INV-1',
    companyId: VICTIM,
    investorType: 'individual',
    legalName: 'A Person',
    attestationAgreed: true,
    documents: [{ name: 'd', url: 'u', type: 't' }]
  };

  it.each(['founder', 'manager', 'investor', 'accountant', 'service_provider'])(
    'ignores a %s\'s body companyId and uses their JWT company',
    async (role) => {
      await controller.submitSelfCertification(
        { body: { ...body }, params: {}, query: {}, user: { userId: 'u', id: 'u', role, companyId: OWN } },
        makeRes()
      );

      // #1609 added a 4th `options` arg carrying `selfOnly`, derived from the
      // JWT. This test's claim is about arguments 1-2 (the investor and the
      // JWT's company winning over the body), which are unchanged.
      expect(svc.submitSelfCertification).toHaveBeenCalledWith('INV-1', OWN, expect.any(Object), { selfOnly: false });
    }
  );

  it('ignores the body companyId on the documents path too', async () => {
    await controller.submitDocuments(
      { body: { ...body }, params: {}, query: {}, user: { userId: 'u', id: 'u', role: 'founder', companyId: OWN } },
      makeRes()
    );

    // #1609 added a 5th `options` arg carrying `selfOnly`, derived from the JWT.
    // This founder is certifying INV-1, not themselves, so it is false — and
    // the company is still the JWT's, which is this test's actual claim.
    expect(svc.submitDocumentVerification).toHaveBeenCalledWith(
      'INV-1',
      OWN,
      expect.any(Array),
      undefined,
      { selfOnly: false }
    );
  });

  it('passes the investorId through so the SERVICE can validate it', async () => {
    // The controller cannot validate the investorId itself without a DB read,
    // and duplicating that read here would be a second place to keep correct.
    // The service is the enforcement point (#973).
    await controller.submitSelfCertification(
      { body: { ...body, investorId: 'INV-FOREIGN' }, params: {}, query: {}, user: { userId: 'u', id: 'u', role: 'founder', companyId: OWN } },
      makeRes()
    );

    // #1609: naming a foreign investor is not self-certification.
    expect(svc.submitSelfCertification).toHaveBeenCalledWith('INV-FOREIGN', OWN, expect.any(Object), { selfOnly: false });
  });

  it('still answers 400 when no company can be resolved at all', async () => {
    const res = makeRes();
    await controller.submitSelfCertification(
      { body: { ...body }, params: {}, query: {}, user: { userId: 'u', id: 'u', role: 'founder' } },
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(svc.submitSelfCertification).not.toHaveBeenCalled();
  });

  it('defaults the investorId to the caller when none is supplied', async () => {
    // The ordinary investor self-certifying for themselves must keep working.
    await controller.submitSelfCertification(
      {
        body: { investorType: 'individual', legalName: 'X', attestationAgreed: true },
        params: {},
        query: {},
        user: { userId: 'u-self', id: 'u-self', role: 'investor', companyId: OWN }
      },
      makeRes()
    );

    // #1609: the caller IS the investor here, so selfOnly is true — though a
    // company is still resolved from the JWT and still enforced.
    expect(svc.submitSelfCertification).toHaveBeenCalledWith('u-self', OWN, expect.any(Object), { selfOnly: true });
  });
});

describe('the override pattern is gone from this file (#1018)', () => {
  it('no handler reads companyId straight off the request body', () => {
    // #965 swept this pattern through the two READ handlers of this file and
    // missed the two in the write handlers. A textual assertion catches the next
    // one rather than relying on another sweep noticing.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'kycController.js'),
      'utf8'
    );

    // Strip comments before matching. The first version of this test FAILED on
    // my own explanatory comment, which quotes the removed line verbatim — a
    // textual guard that matches prose reports the fix itself as the bug. The
    // reverse of that is how #984 found stale conditionals sitting under
    // freshly-corrected comments. Documenting the removed pattern and asserting
    // its absence are both worth doing; they just must not collide.
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    expect(code).not.toMatch(/companyId\s*\|\|\s*req\.user/);
    expect(code).not.toMatch(/req\.(body|query)\.companyId\s*\|\|/);

    // Anti-vacuity: prove the stripper did not simply blank the file, which
    // would make both assertions above trivially true.
    expect(code).toContain('resolveTargetCompanyId(req)');
    expect(code).toContain('exports.submitSelfCertification');
  });
});
