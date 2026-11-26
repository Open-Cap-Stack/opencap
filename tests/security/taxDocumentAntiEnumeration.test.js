'use strict';

/**
 * Tax documents answer 404, not 403, on a cross-company id (#1037)
 *
 * WHY THIS EXISTS
 *
 * #1037 raised this as a QUESTION rather than a bug, correctly: it is an API
 * contract change, and #944 deliberately scoped it out rather than bundling a
 * contract change under a security headline. The issue named exactly what
 * would settle it:
 *
 *   "Whether any frontend branches on 403-vs-404 for this endpoint. If
 *    nothing does, 404 is the better default for this record type. If
 *    something does, it needs coordinating rather than flipping."
 *
 * Answered: NOTHING consumes these endpoints. Searched the opencap-frontend
 * repo (app/, components/, lib/) for `tax-documents` — zero hits — and the
 * backend's own packages/ and scripts/ — also zero. The only 403/404 branching
 * on anything tax-adjacent in the frontend is `/compliance/83b-status` in
 * app/(dashboard)/tax/page.jsx, a different endpoint on a different router.
 *
 * So the coordination risk the issue flagged does not exist, and its own
 * stated default applies.
 *
 * WHY 404 IS RIGHT FOR THIS RECORD TYPE SPECIFICALLY
 *
 * A 403 confirms the id names a real tax document somewhere on the platform.
 * For this record type that confirmation is itself the disclosure: it reveals
 * that a particular stakeholder has a particular tax form for a particular
 * year at a particular company. Confirming someone received a K-1 from a
 * company discloses an equity relationship, with no body required. Tax
 * documents also carry SSNs/TINs and distribution amounts, so this is the
 * record type where leaking least matters most.
 *
 * This matches the majority of the recent scoping work (#897, #899, #934,
 * #942, #984) and the two by-ID fixes landed tonight for the same reason —
 * #1078 (email tracking, where the lookup key is a provider message id that
 * appears in email headers) and #1316's audit. The exception the issue cites,
 * securityIssuanceController (#876), stays 403 and is deliberately not touched
 * here: this change is scoped to the record type whose existence is sensitive.
 *
 * WHY IT CANNOT PASS VACUOUSLY
 *
 * A 404 is trivially achievable by breaking the lookup, which would "pass" an
 * anti-enumeration test while destroying the feature. So every case here is
 * paired with a positive control on the SAME handler: the owner must still
 * receive their own document, and the response bodies for
 * cross-company-vs-nonexistent must be BYTE-IDENTICAL — that indistinguishability
 * is the whole property, and asserting only the status code would miss a
 * handler that leaked the difference in the message.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  findById: jest.fn(),
  find: jest.fn().mockResolvedValue([]),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  update: jest.fn(),
}));

jest.mock('../../services/fileStorageService', () => ({
  downloadFile: jest.fn(),
  uploadFile: jest.fn(),
  deleteFile: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const fileStorageService = require('../../services/fileStorageService');
const controller = require('../../controllers/taxDocumentController');

const OWN = 'company-owner';
const VICTIM = 'company-victim';

function makeRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  res.send = jest.fn(() => res);
  res.setHeader = jest.fn(() => res);
  return res;
}

const req = (over = {}) => ({
  params: { id: 'TAXDOC-001' },
  query: {},
  body: {},
  user: { userId: 'u-1', _id: 'u-1', role: 'admin', companyId: OWN },
  ...over,
});

/** The victim's document, with the fields that would matter if disclosed. */
const victimDoc = {
  documentId: 'TAXDOC-VICTIM',
  row_id: 'row-victim',
  companyId: VICTIM,
  documentType: 'K-1',
  taxYear: 2025,
  stakeholderId: 'STK-VICTIM',
  fileId: 'file-victim',
};

const ownDoc = {
  documentId: 'TAXDOC-OWN',
  row_id: 'row-own',
  companyId: OWN,
  documentType: '1099-DIV',
  taxYear: 2025,
  fileId: 'file-own',
};

/** The by-ID handlers under test, with the service call each must not reach. */
const BY_ID_HANDLERS = [
  ['getTaxDocument', null],
  ['downloadTaxDocument', 'download'],
  ['updateTaxDocument', 'update'],
  ['deleteTaxDocument', 'delete'],
];

const availableHandlers = BY_ID_HANDLERS.filter(
  ([name]) => typeof controller[name] === 'function'
);

describe('#1037 the handlers under test actually exist', () => {
  it('found the by-ID handlers, so the cases below are not vacuous', () => {
    // Anti-vacuity: if a rename makes the filter match nothing, every
    // describe.each below silently runs zero cases.
    expect(availableHandlers.length).toBeGreaterThanOrEqual(3);
  });
});

describe.each(availableHandlers)(
  '#1037 %s answers 404 on another company\'s document',
  (handlerName, serviceCall) => {
    beforeEach(() => jest.clearAllMocks());

    it('answers 404, not 403', async () => {
      databaseAdapter.findById.mockResolvedValue(victimDoc);
      const res = makeRes();

      await controller[handlerName](req(), res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('leaks none of the document in the body', async () => {
      databaseAdapter.findById.mockResolvedValue(victimDoc);
      const res = makeRes();

      await controller[handlerName](req(), res);

      const body = JSON.stringify(res.json.mock.calls[0]?.[0] || {});
      expect(body).not.toContain(VICTIM);
      expect(body).not.toContain('K-1');
      expect(body).not.toContain('STK-VICTIM');
    });

    /**
     * The actual anti-enumeration property, and the reason a status-code-only
     * assertion is not enough: a handler could answer 404 for both cases while
     * still saying "access denied" in one and "not found" in the other, which
     * discloses exactly what 404 was adopted to hide.
     */
    it('is byte-identical to the response for a nonexistent id', async () => {
      databaseAdapter.findById.mockResolvedValue(victimDoc);
      const crossRes = makeRes();
      await controller[handlerName](req(), crossRes);

      // Capture before re-stubbing: jest.clearAllMocks() would wipe crossRes's
      // own spy history too (my first version did exactly that and threw on
      // `mock.calls[0][0]` of an emptied spy), so only the adapter stub is
      // reset, and the recorded values are read out first.
      const crossStatus = crossRes.status.mock.calls[0]?.[0];
      const crossBody = JSON.stringify(crossRes.json.mock.calls[0]?.[0]);

      databaseAdapter.findById.mockReset();
      databaseAdapter.findById.mockResolvedValue(null);
      const missingRes = makeRes();
      await controller[handlerName](req({ params: { id: 'TAXDOC-NOPE' } }), missingRes);

      // Both must have answered at all — otherwise this compares undefined to
      // undefined and passes while proving nothing.
      expect(crossStatus).toBe(404);
      expect(missingRes.status.mock.calls[0]?.[0]).toBe(404);
      expect(crossBody).toBe(JSON.stringify(missingRes.json.mock.calls[0]?.[0]));
      expect(crossBody).not.toBe(undefined);
    });

    it('does not act on the document', async () => {
      databaseAdapter.findById.mockResolvedValue(victimDoc);
      const res = makeRes();

      await controller[handlerName](req({ body: { documentType: 'pwned' } }), res);

      // A 404 on the response while still having acted would be the worst
      // outcome: silent cross-tenant mutation behind an anti-enumeration code.
      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
      expect(databaseAdapter.update).not.toHaveBeenCalled();
      if (serviceCall === 'download') {
        expect(fileStorageService.downloadFile).not.toHaveBeenCalled();
      }
      if (serviceCall === 'delete') {
        expect(fileStorageService.deleteFile).not.toHaveBeenCalled();
      }
    });
  }
);

describe('#1037 the owner is unaffected — 404 must not come from a broken lookup', () => {
  beforeEach(() => jest.clearAllMocks());

  it('getTaxDocument still serves the caller their own document', async () => {
    databaseAdapter.findById.mockResolvedValue(ownDoc);
    const res = makeRes();

    await controller.getTaxDocument(req(), res);

    // The positive control that makes the 404 cases meaningful: breaking the
    // lookup would satisfy every assertion above while destroying the feature.
    expect(res.status).not.toHaveBeenCalledWith(404);
    expect(res.status).not.toHaveBeenCalledWith(403);
    const body = JSON.stringify(res.json.mock.calls[0]?.[0] || {});
    expect(body).toContain('TAXDOC-OWN');
  });

  it('super_admin still crosses companies, since only it is platform-wide', async () => {
    databaseAdapter.findById.mockResolvedValue(victimDoc);
    const res = makeRes();

    await controller.getTaxDocument(
      req({ user: { userId: 'u-2', _id: 'u-2', role: 'super_admin', companyId: OWN } }), res
    );

    expect(res.status).not.toHaveBeenCalledWith(404);
    expect(res.status).not.toHaveBeenCalledWith(403);
  });

  it('a genuinely missing document still 404s', async () => {
    databaseAdapter.findById.mockResolvedValue(null);
    const res = makeRes();

    await controller.getTaxDocument(req({ params: { id: 'TAXDOC-NOPE' } }), res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});

describe('#1037 the fixture cannot make this pass vacuously', () => {
  it('keeps the two companies distinct and the documents attributed', () => {
    expect(OWN).not.toBe(VICTIM);
    expect(victimDoc.companyId).toBe(VICTIM);
    expect(ownDoc.companyId).toBe(OWN);
  });

  it('uses a caller role that is genuinely NOT platform-wide', () => {
    // Read fresh from the shared definition: `admin` is company-scoped per
    // #1007/#1008. If it were ever re-added to the platform tier, every
    // cross-company case above would become a false expectation.
    const { PLATFORM_ROLES } = require('../../middleware/companyScope');
    expect(PLATFORM_ROLES.has('admin')).toBe(false);
    expect(PLATFORM_ROLES.has('super_admin')).toBe(true);
  });
});
