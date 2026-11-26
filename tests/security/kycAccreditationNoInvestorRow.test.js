/**
 * Issue #879: self-certification silently fails to persist accreditation for an
 * investor who has no `Investor` stakeholder row.
 *
 * `submitSelfCertification` creates the KYCVerification correctly, then calls
 * `Investor.updateByInvestorId(...)` to set the DENORMALIZED
 * `accreditedInvestor` flag. That resolves to
 * `baseModel.updateOne({ investorId, _type: 'investor' }, ...)`, and
 * `ZeroDBModel.updateOne` does a `findOne` first and returns
 * `{ modifiedCount: 0, matchedCount: 0 }` with NO error when nothing matches —
 * it is not an upsert.
 *
 * So for the (common) investor with no Investor row:
 *   POST /kyc/self-certify  -> 201 { success: true, status: 'approved' }
 *   GET  /kyc/status        -> 200 { isAccredited: false, status: 'not_found' }
 *
 * — the status call flatly contradicts the 201 the caller just received, and
 * `requireAccreditation` (which gates real money movement) keeps refusing them
 * forever with no feedback loop. That population is not an edge case:
 * authController never creates an Investor record, so every investor-role
 * account from normal registration or an SPV invite link is in it.
 *
 * THE FIX IS NOT THE ONE THE ISSUE SUGGESTS, DELIBERATELY.
 *
 * #879 proposes making `Investor.updateByInvestorId` upsert. That would
 * manufacture a stakeholder row from KYC data, and `Investor` is
 * `createModel('stakeholders', ...)` — the cap table. The required fields
 * (`name`, `investorType`, `companyId`) would have to be synthesised, and the
 * row would then appear in stakeholder listings, cap-table exports and
 * ownership maths as a holder of zero shares that nobody created. Writing
 * phantom rows into the cap table to cache a boolean is a worse outcome than
 * the bug.
 *
 * `KYCVerification` is already the authoritative record — it has the
 * investorId, companyId, status, verificationId and expiresAt. The Investor
 * flag is a denormalized CACHE of it. So the read falls back to the source of
 * truth when the cache row does not exist, and the cache is still updated when
 * it does. No synthetic cap-table rows, and no divergence between the two.
 */

jest.mock('../../models/Investor', () => ({
  findOne: jest.fn(),
  findByInvestorId: jest.fn(),
  updateByInvestorId: jest.fn(),
  create: jest.fn(),
}));

jest.mock('../../models/KYCVerification', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  STATUSES: ['draft', 'submitted', 'under_review', 'approved', 'rejected', 'info_requested', 'expired'],
  VERIFICATION_TYPES: ['self_certification', 'document_review', 'third_party_letter'],
  OFFERING_TYPES: ['506b', '506c', 'general'],
}));

jest.mock('../../models/KYCAuditLog', () => ({
  create: jest.fn().mockResolvedValue({}),
  find: jest.fn().mockResolvedValue([]),
}));

const Investor = require('../../models/Investor');
const KYCVerification = require('../../models/KYCVerification');
const KYCAuditLog = require('../../models/KYCAuditLog');

const kycService = require('../../services/kycVerificationService');

const INVESTOR_ID = 'INV-SELFREG-1';
const COMPANY = 'ainative-studio';
const OTHER_COMPANY = 'spacetime-industries';

const future = () => new Date(Date.now() + 200 * 24 * 3600 * 1000).toISOString();
const past = () => new Date(Date.now() - 24 * 3600 * 1000).toISOString();

/** An approved self-certification, as submitSelfCertification writes it. */
function approvedVerification(overrides = {}) {
  return {
    verificationId: 'kyc_abc123',
    investorId: INVESTOR_ID,
    companyId: COMPANY,
    verificationType: 'self_certification',
    offeringType: '506b',
    status: 'approved',
    submittedAt: new Date().toISOString(),
    reviewedAt: new Date().toISOString(),
    expiresAt: future(),
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  // THE PREMISE OF THIS WHOLE FILE: there is no Investor row.
  Investor.findOne.mockResolvedValue(null);
  Investor.findByInvestorId.mockResolvedValue(null);
  // updateOne on a non-existent row is a silent no-op, not an error.
  Investor.updateByInvestorId.mockResolvedValue(null);
  KYCVerification.create.mockImplementation(async (d) => ({ ...d }));
  KYCVerification.find.mockResolvedValue([]);
  KYCAuditLog.create.mockResolvedValue({});
});

describe('#879 self-certification must take effect without an Investor row', () => {
  it('still records the verification', async () => {
    const out = await kycService.submitSelfCertification(INVESTOR_ID, COMPANY, {
      investorType: 'accredited_individual',
      legalName: 'Jane Investor',
      attestationAgreed: true,
    });

    expect(out.status).toBe('approved');
    expect(KYCVerification.create).toHaveBeenCalled();
  });

  it('reports accredited afterwards instead of not_found', async () => {
    // THE BUG. The 201 above told the caller they were accredited; this call
    // said 'not_found'. Those cannot both be the truth.
    KYCVerification.find.mockResolvedValue([approvedVerification()]);

    const status = await kycService.checkAccreditationStatus(INVESTOR_ID);

    expect(status.status).not.toBe('not_found');
    expect(status.isAccredited).toBe(true);
    expect(status.status).toBe('verified');
  });

  it('reports the verification id and expiry from the authoritative record', async () => {
    KYCVerification.find.mockResolvedValue([approvedVerification()]);

    const status = await kycService.checkAccreditationStatus(INVESTOR_ID);

    expect(status.verificationId).toBe('kyc_abc123');
    expect(status.expiresAt).toBeTruthy();
    expect(status.daysUntilExpiry).toBeGreaterThan(0);
  });

  it('does not invent an Investor stakeholder row to cache the flag', async () => {
    // The issue's suggested upsert would write into `stakeholders` — the cap
    // table — synthesising name/investorType/companyId for a holder of zero
    // shares that nobody created. That row would then show up in stakeholder
    // listings, exports and ownership maths.
    await kycService.submitSelfCertification(INVESTOR_ID, COMPANY, {
      investorType: 'accredited_individual',
      legalName: 'Jane Investor',
      attestationAgreed: true,
    });

    expect(Investor.create).not.toHaveBeenCalled();
  });
});

describe('#879 the Investor cache is still used and written when it exists', () => {
  // The fallback must not become the only path — that would quietly drop the
  // denormalized flag and the expiry transition that already work.
  it('still writes the denormalized flag when a row exists', async () => {
    Investor.findOne.mockResolvedValue({ investorId: INVESTOR_ID, companyId: COMPANY, name: 'Jane' });

    await kycService.submitSelfCertification(INVESTOR_ID, COMPANY, {
      investorType: 'accredited_individual',
      legalName: 'Jane Investor',
      attestationAgreed: true,
    });

    expect(Investor.updateByInvestorId).toHaveBeenCalledWith(
      INVESTOR_ID,
      expect.objectContaining({ accreditedInvestor: true })
    );
  });

  it('reads the flag from the Investor row when one exists', async () => {
    Investor.findOne.mockResolvedValue({
      investorId: INVESTOR_ID,
      companyId: COMPANY,
      accreditedInvestor: true,
      accreditationExpiryDate: future(),
      kycVerificationId: 'kyc_from_row',
    });

    const status = await kycService.checkAccreditationStatus(INVESTOR_ID);

    expect(status.isAccredited).toBe(true);
    expect(status.verificationId).toBe('kyc_from_row');
    // The cache answered, so the fallback need not have been consulted.
  });

  it('still reports not_verified for a row that exists but is unaccredited', async () => {
    Investor.findOne.mockResolvedValue({
      investorId: INVESTOR_ID, companyId: COMPANY, accreditedInvestor: false,
    });

    const status = await kycService.checkAccreditationStatus(INVESTOR_ID);
    expect(status.isAccredited).toBe(false);
    expect(status.status).toBe('not_verified');
  });

  it('still expires an accredited row whose expiry has passed', async () => {
    Investor.findOne.mockResolvedValue({
      investorId: INVESTOR_ID,
      companyId: COMPANY,
      accreditedInvestor: true,
      accreditationExpiryDate: past(),
    });

    const status = await kycService.checkAccreditationStatus(INVESTOR_ID);

    expect(status.isAccredited).toBe(false);
    expect(status.status).toBe('expired');
    expect(Investor.updateByInvestorId).toHaveBeenCalledWith(
      INVESTOR_ID,
      expect.objectContaining({ accreditedInvestor: false })
    );
  });
});

describe('#879 the fallback must not become a way to be accredited without one', () => {
  // This is the half that matters most: checkAccreditationStatus gates
  // requireAccreditation, which gates real money movement. Reading a second
  // source widens what can grant accreditation, so every non-approved shape
  // must still refuse.
  it('refuses when there is neither a row nor any verification', async () => {
    const status = await kycService.checkAccreditationStatus(INVESTOR_ID);

    expect(status.isAccredited).toBe(false);
    expect(status.status).toBe('not_found');
  });

  ['draft', 'submitted', 'under_review', 'rejected', 'info_requested', 'expired'].forEach((status) => {
    it(`refuses on a '${status}' verification`, async () => {
      KYCVerification.find.mockResolvedValue([approvedVerification({ status })]);

      const out = await kycService.checkAccreditationStatus(INVESTOR_ID);
      expect(out.isAccredited).toBe(false);
      expect(out.status).not.toBe('verified');
    });
  });

  it('refuses on an approved verification whose expiry has passed', async () => {
    KYCVerification.find.mockResolvedValue([approvedVerification({ expiresAt: past() })]);

    const out = await kycService.checkAccreditationStatus(INVESTOR_ID);
    expect(out.isAccredited).toBe(false);
    expect(out.status).toBe('expired');
  });

  it('refuses on an approved verification with no expiry at all', async () => {
    // An accreditation with no expiry is not a perpetual one — Reg D
    // accreditation is time-bounded, and a missing expiry is missing data, not
    // permission. Treating absent as "never expires" would make the weakest
    // record the strongest.
    KYCVerification.find.mockResolvedValue([approvedVerification({ expiresAt: null })]);

    const out = await kycService.checkAccreditationStatus(INVESTOR_ID);
    expect(out.isAccredited).toBe(false);
  });

  it('uses the most recent verification when several exist', async () => {
    // A later rejection must not be masked by an earlier approval.
    KYCVerification.find.mockResolvedValue([
      approvedVerification({ verificationId: 'kyc_old', status: 'approved', reviewedAt: '2026-01-01T00:00:00.000Z' }),
      approvedVerification({ verificationId: 'kyc_new', status: 'rejected', reviewedAt: '2026-06-01T00:00:00.000Z' }),
    ]);

    const out = await kycService.checkAccreditationStatus(INVESTOR_ID);
    expect(out.isAccredited).toBe(false);
  });

  it('prefers a later approval over an earlier rejection too', async () => {
    KYCVerification.find.mockResolvedValue([
      approvedVerification({ verificationId: 'kyc_old', status: 'rejected', reviewedAt: '2026-01-01T00:00:00.000Z' }),
      approvedVerification({ verificationId: 'kyc_new', status: 'approved', reviewedAt: '2026-06-01T00:00:00.000Z' }),
    ]);

    const out = await kycService.checkAccreditationStatus(INVESTOR_ID);
    expect(out.isAccredited).toBe(true);
    expect(out.verificationId).toBe('kyc_new');
  });

  it('scopes the fallback lookup to the investor, not the whole table', async () => {
    await kycService.checkAccreditationStatus(INVESTOR_ID);

    expect(KYCVerification.find).toHaveBeenCalled();
    const [filter] = KYCVerification.find.mock.calls[0];
    expect(filter.investorId).toBe(INVESTOR_ID);
  });

  it('drops a verification row belonging to a different investor', async () => {
    // ZeroDB substring-matches JSON string fields on reads (#979), so the
    // filter above is not a guarantee — an exact check is required, or
    // 'INV-SELFREG-1' could be satisfied by 'INV-SELFREG-12'.
    KYCVerification.find.mockResolvedValue([
      approvedVerification({ investorId: `${INVESTOR_ID}0`, status: 'approved' }),
    ]);

    const out = await kycService.checkAccreditationStatus(INVESTOR_ID);
    expect(out.isAccredited).toBe(false);
    expect(out.status).toBe('not_found');
  });
});

describe('#879 the fallback must not cross a company boundary', () => {
  // checkAccreditationStatus takes only an investorId today, so this asserts
  // the fallback does not WIDEN anything: it must not let a verification
  // issued under one company accredit an investor the caller scopes elsewhere.
  it('accepts an optional company scope and honours it', async () => {
    KYCVerification.find.mockResolvedValue([approvedVerification({ companyId: OTHER_COMPANY })]);

    const out = await kycService.checkAccreditationStatus(INVESTOR_ID, COMPANY);
    expect(out.isAccredited).toBe(false);
  });

  it('still works when no company scope is passed (existing callers)', async () => {
    KYCVerification.find.mockResolvedValue([approvedVerification()]);

    const out = await kycService.checkAccreditationStatus(INVESTOR_ID);
    expect(out.isAccredited).toBe(true);
  });
});
