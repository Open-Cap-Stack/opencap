'use strict';

/**
 * Issue #1609 (residual) — the denormalized Investor update fails on EVERY
 * self-certification, because it populates `accreditationMethod` from a field
 * in a different vocabulary.
 *
 * ## Measured in production, not inferred
 *
 * Railway deploy log for service `opencapstack.com`, on four fresh
 * self-registered accounts, one line per successful 201:
 *
 *     [kyc #1609] denormalized Investor update skipped for qa.kyc.spva3.…:
 *       Invalid accreditationMethod: individual.
 *       KYCVerification kyc_e836a30b-… is authoritative and was written.
 *
 * `services/kycVerificationService.js` passed `accreditationMethod:
 * certData.investorType`. Two unrelated enums:
 *
 *   KYC payload `investorType`          individual | entity
 *   Investor `accreditationMethod`      income | net_worth | professional | entity
 *                                       (models/Investor.js:34)
 *
 * They intersect only at `entity`, which is exactly why this reads as correct
 * on inspection — and why it is not. `individual` is not in the enum, so
 * `Investor.updateByInvestorId` throws for every individual self-certifier.
 *
 * Note also that `Investor.investorType` is a THIRD vocabulary
 * (angel | venture_capital | private_equity | …), so the KYC field is not the
 * same concept as the Investor field of the same name either.
 *
 * ## Why this is worse than the case #1639's catch was written for
 *
 * That try/catch exists to tolerate a self-registered investor having no
 * `Investor` row — a genuine, benign condition (#1619). But a field-vocabulary
 * mismatch also fails for a real investor who DOES have a row, and the catch
 * turns that into a `console.warn`. The comment above it anticipates precisely
 * this:
 *
 *     "a failure here on an investor who DOES have a row is a real
 *      inconsistency worth seeing"
 *
 * It was happening 100% of the time, visible only in logs. A catch that was
 * right about one cause silently absorbed a second.
 *
 * ## Why no existing test caught it
 *
 * `tests/security/kycAccreditationNoInvestorRow.test.js` mocks
 * `Investor.updateByInvestorId` as a bare `jest.fn()`, so no enum is ever
 * validated — a bare mock resolves happily whatever you hand it. Its fixtures
 * also pass `investorType: 'accredited_individual'`, a value in NONE of the
 * three vocabularies, so even the payload could not have revealed the clash.
 *
 * That file is a sound test of what it is about (the missing-row path) and is
 * not weakened here. The lesson is narrower: a validating model must be
 * exercised for real when the thing under test is whether a value passes
 * validation. So the first describe below drives the REAL `Investor` model
 * with only the transport stubbed.
 *
 * ## The fix, and why not a rename
 *
 * There is no correct value to map to. `submitSelfCertification` validates
 * only `investorType`, `legalName` and `attestationAgreed`; the accreditation
 * BASIS is never captured — `attestations` is freeform and `KYCVerification`
 * declares no basis field. And `accreditationMethod` is written in exactly one
 * place and read NOWHERE (grepped across controllers/services/routes/models).
 *
 * So the field is no longer populated from an incompatible source. Collecting
 * a real, validated basis is a schema and API change and belongs to the
 * compliance decision still open on #1609 — not to a one-field correctness fix.
 */

process.env.SKIP_DB_SETUP = 'true';

const Investor = require('../../models/Investor');

const INVESTOR_ID = 'inv-1609-vocab';
const COMPANY = 'COMP-1609';

/**
 * ACCREDITATION_METHODS is not exported, so it is read from the source. That
 * is deliberate: hard-coding the list here would let the test keep passing
 * against a changed enum, which is the drift this file exists to catch.
 */
const ACCREDITATION_METHODS = (() => {
  const src = require('fs').readFileSync(require.resolve('../../models/Investor'), 'utf8');
  const m = src.match(/const ACCREDITATION_METHODS = \[([^\]]+)\]/);
  if (!m) throw new Error('ACCREDITATION_METHODS not found in models/Investor.js');
  return m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
})();

describe('#1609 the premise: the two vocabularies really are incompatible', () => {
  it('ACCREDITATION_METHODS does not contain "individual"', () => {
    // If this ever becomes false the bug disappears on its own and the rest of
    // this file would be passing for the wrong reason.
    expect(ACCREDITATION_METHODS).not.toContain('individual');
    expect(ACCREDITATION_METHODS).toEqual(
      expect.arrayContaining(['income', 'net_worth', 'professional', 'entity'])
    );
  });

  it('the REAL model rejects "individual" as an accreditationMethod', () => {
    // Driven against the real validator, which is the step the existing suite's
    // bare jest.fn() mock skips. This is the production error, verbatim.
    expect(
      Investor.updateByInvestorId(INVESTOR_ID, { accreditationMethod: 'individual' })
    ).rejects.toThrow(/Invalid accreditationMethod: individual/);
  });

  it('rejects "entity" only by coincidence of overlap — it is accepted', () => {
    // Records WHY this was not obvious: the one value the two enums share is
    // valid, so an entity self-certifier never saw the failure.
    expect(ACCREDITATION_METHODS).toContain('entity');
  });
});

describe('#1609 self-certification must not write an invalid accreditationMethod', () => {
  let kycService;
  let updateSpy;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();

    // The transport only. Investor's VALIDATION is real — that is the point.
    jest.doMock('../../models/KYCVerification', () => ({
      create: jest.fn().mockResolvedValue({ verificationId: 'kyc_test_1609' }),
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    }));
    jest.doMock('../../models/KYCAuditLog', () => ({
      create: jest.fn().mockResolvedValue({}),
    }));

    // eslint-disable-next-line global-require
    const RealInvestor = require('../../models/Investor');
    updateSpy = jest.spyOn(RealInvestor, 'updateByInvestorId');
    jest.spyOn(RealInvestor, 'findOne').mockResolvedValue({
      investorId: INVESTOR_ID, companyId: COMPANY, name: 'Jane',
    });
    jest.spyOn(RealInvestor, 'findByInvestorId').mockResolvedValue({
      investorId: INVESTOR_ID, companyId: COMPANY,
    });

    // eslint-disable-next-line global-require
    kycService = require('../../services/kycVerificationService');
  });

  afterEach(() => jest.restoreAllMocks());

  const certify = (investorType) =>
    kycService.submitSelfCertification(
      INVESTOR_ID,
      COMPANY,
      { investorType, legalName: 'Jane Investor', attestationAgreed: true },
      { selfOnly: true }
    );

  it('never passes an out-of-enum accreditationMethod for an individual', async () => {
    // THE CORE ASSERTION. Pre-fix this received
    // `accreditationMethod: 'individual'` and the real validator threw, so the
    // denormalized row was never updated — for every individual, every time.
    await certify('individual');

    expect(updateSpy).toHaveBeenCalled();
    const payload = updateSpy.mock.calls[0][1];

    if ('accreditationMethod' in payload) {
      expect(ACCREDITATION_METHODS).toContain(payload.accreditationMethod);
    } else {
      // Not populating it is the chosen fix: there is no basis to populate it
      // FROM, and nothing reads it.
      expect(payload).not.toHaveProperty('accreditationMethod');
    }
  });

  it('the update actually SUCCEEDS rather than being swallowed by the catch', async () => {
    // The distinction that matters. #1639's catch means a failing update still
    // yields a 201, so asserting the response proves nothing — the pre-fix code
    // passes any status assertion. Only the model call tells the truth.
    await certify('individual');

    await expect(updateSpy.mock.results[0].value).resolves.toBeDefined();
  });

  it('still writes the authoritative accreditation flag', async () => {
    // The denormalization must not be dropped wholesale to dodge the enum —
    // `accreditedInvestor` is what a cap-table badge reads.
    await certify('individual');

    expect(updateSpy).toHaveBeenCalledWith(
      INVESTOR_ID,
      expect.objectContaining({
        accreditedInvestor: true,
        kycVerificationId: 'kyc_test_1609',
      })
    );
  });

  it('works for an entity too, not only the value that used to pass', async () => {
    // `entity` is in both enums, so it was the one input that already worked.
    // It must keep working, and must not be special-cased.
    await certify('entity');

    const payload = updateSpy.mock.calls[0][1];
    if ('accreditationMethod' in payload) {
      expect(ACCREDITATION_METHODS).toContain(payload.accreditationMethod);
    }
    await expect(updateSpy.mock.results[0].value).resolves.toBeDefined();
  });

  it('does not leak the KYC investorType onto the Investor row', async () => {
    // A third vocabulary clash waiting to happen: Investor.investorType is
    // angel | venture_capital | …, so writing the KYC payload's `individual`
    // there would throw the same way under a different field name.
    await certify('individual');

    expect(updateSpy.mock.calls[0][1]).not.toHaveProperty('investorType');
  });
});

describe('#1609 a genuinely missing Investor row is still tolerated (#1619)', () => {
  let kycService;
  let updateSpy;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('../../models/KYCVerification', () => ({
      create: jest.fn().mockResolvedValue({ verificationId: 'kyc_test_norow' }),
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
    }));
    jest.doMock('../../models/KYCAuditLog', () => ({
      create: jest.fn().mockResolvedValue({}),
    }));

    // eslint-disable-next-line global-require
    const RealInvestor = require('../../models/Investor');
    jest.spyOn(RealInvestor, 'findOne').mockResolvedValue(null);
    updateSpy = jest
      .spyOn(RealInvestor, 'updateByInvestorId')
      .mockRejectedValue(new Error('Investor not found'));

    // eslint-disable-next-line global-require
    kycService = require('../../services/kycVerificationService');
  });

  afterEach(() => jest.restoreAllMocks());

  it('still returns the verification when the denormalized write fails', async () => {
    // Anti-over-correction. This fix must not remove #1619's tolerance: a
    // self-registered investor legitimately has no Investor row, and
    // KYCVerification is the authority. Throwing here is what wrote an
    // approved record while telling the caller it failed, and minted 11
    // duplicates in production.
    const verification = await require('../../services/kycVerificationService')
      .submitSelfCertification(
        INVESTOR_ID,
        null,
        { investorType: 'individual', legalName: 'Jane', attestationAgreed: true },
        { selfOnly: true }
      );

    expect(verification.verificationId).toBe('kyc_test_norow');
    expect(updateSpy).toHaveBeenCalled();
  });
});
