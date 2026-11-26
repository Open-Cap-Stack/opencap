/**
 * Regression tests for issue #954
 *
 * BUG: every by-ID endpoint in routes/v1/digitalSignatureRoutes.js is gated by
 * hasRole(['super_admin','admin','founder','manager','service_provider']),
 * which only proves the caller holds one of those roles at SOME company.
 * controllers/digitalSignatureController.js never compared the resolved
 * DigitalSignature record's companyId against req.user.companyId anywhere in
 * the file.
 *
 * So a manager or founder at Company A could, against Company B's executed
 * legal documents (stock certificates, RSPAs, 83(b) forms) by id alone:
 *
 *   GET    /:id                read the full request
 *   PUT    /:id                rewrite it
 *   DELETE /:id                destroy it
 *   POST   /:id/send           send it to signers
 *   POST   /:id/sign           RECORD A SIGNATURE on it
 *   POST   /:id/decline        decline on a signer's behalf
 *   POST   /:id/view           record a view event
 *   POST   /:id/cancel         cancel the workflow
 *   POST   /:id/void           void an executed document
 *   POST   /:id/reminder       send mail to its signers
 *   GET    /:id/signing-link   mint a signing credential for it
 *   GET    /:id/status         read its progress
 *   GET    /:id/audit-trail    read who signed what, when, from which IP
 *   GET    /:id/download       DOWNLOAD THE SIGNED PDF
 *
 * Two list endpoints were unscoped as well: getRequestsBySignerEmail queried
 * by signer email across every tenant, and getExpiringRequests had no company
 * term at all.
 *
 * These tests drive each handler as a legitimate non-admin caller at
 * ATTACKER_COMPANY against a record owned by VICTIM_COMPANY, and assert both
 * that the refusal happens AND that the downstream effect never fired.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn()
}));

jest.mock('../../services/digitalSignatureService', () => ({
  createSignatureRequest: jest.fn(),
  sendSignatureRequest: jest.fn(),
  recordView: jest.fn(),
  recordSignature: jest.fn(),
  recordDecline: jest.fn(),
  cancelSignatureRequest: jest.fn(),
  sendReminder: jest.fn(),
  generateSigningLink: jest.fn(),
  getSignatureStatus: jest.fn(),
  getAuditTrail: jest.fn(),
  handleProviderCallback: jest.fn(),
  expireSignatureRequests: jest.fn()
}));

const controller = require('../../controllers/digitalSignatureController');
const databaseAdapter = require('../../services/databaseAdapter');
const DigitalSignatureService = require('../../services/digitalSignatureService');

const ATTACKER_COMPANY = 'company-attacker';
const VICTIM_COMPANY = 'company-victim';

// The non-admin roles routes/v1/digitalSignatureRoutes.js admits.
const NON_ADMIN_ROLES = ['founder', 'manager', 'service_provider'];

// A marker that must never appear in a response. Asserting on the marker rather
// than on the status code alone matters: a cross-company 404 is ambiguous
// between "refused" and "genuinely missing", so the test that proves data did
// not escape is the one that looks for the victim's own content.
const VICTIM_MARKER = 'victim-only-signed-document-url';

const victimRequest = () => ({
  _id: 'sig-victim',
  signatureId: 'SIG-VICTIM1',
  companyId: VICTIM_COMPANY,
  status: 'completed',
  documentTitle: 'Series A Stock Purchase Agreement',
  signedDocument: { url: VICTIM_MARKER, filename: 'executed.pdf' },
  auditTrail: [{ event: 'signed', signerEmail: 'founder@victim.example' }]
});

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis()
});

const makeReq = (role, { params = {}, query = {}, body = {}, companyId = ATTACKER_COMPANY } = {}) => ({
  params,
  query,
  body,
  ip: '203.0.113.9',
  headers: { 'user-agent': 'jest' },
  user: { _id: 'user-attacker', userId: 'user-attacker', role, companyId }
});

describe('digitalSignatureController company ownership (#954)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Whatever id is asked for, the DB holds the victim's record.
    databaseAdapter.findById.mockResolvedValue(victimRequest());
  });

  // Each case: the handler, and the effect that must NOT happen.
  const byIdCases = [
    {
      name: 'getSignatureRequestById',
      run: (req, res) => controller.getSignatureRequestById(req, res)
    },
    {
      name: 'updateSignatureRequest',
      run: (req, res) => controller.updateSignatureRequest(req, res),
      body: { status: 'voided' },
      effect: () => databaseAdapter.findByIdAndUpdate
    },
    {
      name: 'deleteSignatureRequest',
      run: (req, res) => controller.deleteSignatureRequest(req, res),
      effect: () => databaseAdapter.findByIdAndDelete
    },
    {
      name: 'sendSignatureRequest',
      run: (req, res) => controller.sendSignatureRequest(req, res),
      effect: () => DigitalSignatureService.sendSignatureRequest
    },
    {
      name: 'recordView',
      run: (req, res) => controller.recordView(req, res),
      body: { signerEmail: 'a@b.c' },
      effect: () => DigitalSignatureService.recordView
    },
    {
      name: 'recordSignature',
      run: (req, res) => controller.recordSignature(req, res),
      body: { signerEmail: 'a@b.c', signatureData: 'x' },
      effect: () => DigitalSignatureService.recordSignature
    },
    {
      name: 'recordDecline',
      run: (req, res) => controller.recordDecline(req, res),
      body: { signerEmail: 'a@b.c', reason: 'no' },
      effect: () => DigitalSignatureService.recordDecline
    },
    {
      name: 'cancelSignatureRequest',
      run: (req, res) => controller.cancelSignatureRequest(req, res),
      body: { reason: 'because' },
      effect: () => DigitalSignatureService.cancelSignatureRequest
    },
    {
      name: 'sendReminder',
      run: (req, res) => controller.sendReminder(req, res),
      body: { signerEmail: 'a@b.c' },
      effect: () => DigitalSignatureService.sendReminder
    },
    {
      name: 'getSigningLink',
      run: (req, res) => controller.getSigningLink(req, res),
      query: { signerEmail: 'a@b.c' },
      effect: () => DigitalSignatureService.generateSigningLink
    },
    {
      name: 'getSignatureStatus',
      run: (req, res) => controller.getSignatureStatus(req, res),
      effect: () => DigitalSignatureService.getSignatureStatus
    },
    {
      name: 'getAuditTrail',
      run: (req, res) => controller.getAuditTrail(req, res),
      effect: () => DigitalSignatureService.getAuditTrail
    },
    {
      name: 'voidSignatureRequest',
      run: (req, res) => controller.voidSignatureRequest(req, res),
      body: { reason: 'because' },
      effect: () => databaseAdapter.findByIdAndUpdate
    },
    {
      name: 'downloadSignedDocument',
      run: (req, res) => controller.downloadSignedDocument(req, res)
    }
  ];

  describe.each(byIdCases)('$name', ({ run, body = {}, query = {}, effect }) => {
    it.each(NON_ADMIN_ROLES)('refuses a %s at another company', async (role) => {
      const req = makeReq(role, { params: { id: 'sig-victim' }, body: { ...body }, query: { ...query } });
      const res = makeRes();

      await run(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      if (effect) {
        expect(effect()).not.toHaveBeenCalled();
      }
    });

    it.each(NON_ADMIN_ROLES)(
      'never leaks the victim record to a %s, whatever the status code',
      async (role) => {
        const req = makeReq(role, { params: { id: 'sig-victim' }, body: { ...body }, query: { ...query } });
        const res = makeRes();

        await run(req, res);

        const sent = JSON.stringify(res.json.mock.calls);
        expect(sent).not.toContain(VICTIM_MARKER);
        expect(sent).not.toContain('Series A Stock Purchase Agreement');
        expect(sent).not.toContain('founder@victim.example');
      }
    );

    it('still serves the owning company', async () => {
      databaseAdapter.findById.mockResolvedValue({
        ...victimRequest(),
        companyId: ATTACKER_COMPANY
      });
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({ modified_count: 1 });
      databaseAdapter.findByIdAndDelete.mockResolvedValue({ deleted_count: 1 });

      const req = makeReq('manager', {
        params: { id: 'sig-own' },
        body: { ...body },
        query: { ...query }
      });
      const res = makeRes();

      await run(req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('still serves super_admin across companies', async () => {
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({ modified_count: 1 });
      databaseAdapter.findByIdAndDelete.mockResolvedValue({ deleted_count: 1 });

      const req = makeReq('super_admin', {
        params: { id: 'sig-victim' },
        body: { ...body },
        query: { ...query }
      });
      const res = makeRes();

      await run(req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
    });
  });

  describe('write-side ordering', () => {
    // The check must gate the write, not follow it. updateSignatureRequest and
    // deleteSignatureRequest previously mutated first and inspected the result
    // afterwards, so a cross-tenant write had already landed by the time
    // anything was looked at.
    it('does not write before deciding, on update', async () => {
      const req = makeReq('manager', {
        params: { id: 'sig-victim' },
        body: { documentTitle: 'hijacked' }
      });
      await controller.updateSignatureRequest(req, makeRes());

      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('does not delete before deciding', async () => {
      const req = makeReq('manager', { params: { id: 'sig-victim' } });
      await controller.deleteSignatureRequest(req, makeRes());

      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('does not let an update reassign the record to another company', async () => {
      databaseAdapter.findById.mockResolvedValue({
        _id: 'sig-own',
        companyId: ATTACKER_COMPANY,
        status: 'draft'
      });
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({ modified_count: 1 });

      const req = makeReq('manager', {
        params: { id: 'sig-own' },
        body: { documentTitle: 'fine', companyId: VICTIM_COMPANY }
      });
      await controller.updateSignatureRequest(req, makeRes());

      const update = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
      expect(update).not.toHaveProperty('companyId');
      expect(update.documentTitle).toBe('fine');
    });
  });

  describe('list endpoints are company-scoped', () => {
    beforeEach(() => {
      databaseAdapter.find.mockResolvedValue([]);
    });

    it.each(NON_ADMIN_ROLES)(
      'getRequestsBySignerEmail pins a %s to their own company',
      async (role) => {
        const req = makeReq(role, { query: { email: 'signer@example.com' } });
        await controller.getRequestsBySignerEmail(req, makeRes());

        expect(databaseAdapter.find).toHaveBeenCalledWith(
          'DigitalSignature',
          expect.objectContaining({ companyId: ATTACKER_COMPANY })
        );
      }
    );

    it('getRequestsBySignerEmail ignores a companyId query override', async () => {
      const req = makeReq('manager', {
        query: { email: 'signer@example.com', companyId: VICTIM_COMPANY }
      });
      await controller.getRequestsBySignerEmail(req, makeRes());

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DigitalSignature',
        expect.objectContaining({ companyId: ATTACKER_COMPANY })
      );
    });

    it.each(NON_ADMIN_ROLES)(
      'getExpiringRequests pins a %s to their own company',
      async (role) => {
        const req = makeReq(role, { query: { days: '7' } });
        await controller.getExpiringRequests(req, makeRes());

        expect(databaseAdapter.find).toHaveBeenCalledWith(
          'DigitalSignature',
          expect.objectContaining({ companyId: ATTACKER_COMPANY })
        );
      }
    );

    it('returns nothing rather than everything when a non-admin has no company', async () => {
      // A falsy company must never mean "unconstrained read" (#834 shape).
      // Built by hand rather than via makeReq, whose `companyId = ATTACKER`
      // default parameter would reinstate a company for an explicit undefined.
      const req = {
        params: {},
        query: { email: 'x@y.z' },
        body: {},
        headers: {},
        user: { _id: 'user-x', userId: 'user-x', role: 'manager' }
      };
      const res = makeRes();
      await controller.getRequestsBySignerEmail(req, res);

      expect(databaseAdapter.find).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith([]);
    });
  });

  describe('createSignatureRequest cannot be pointed at another company', () => {
    it('ignores a body companyId from a non-admin caller', async () => {
      DigitalSignatureService.createSignatureRequest.mockResolvedValue({ signatureId: 'SIG-NEW' });

      const req = makeReq('manager', {
        body: { companyId: VICTIM_COMPANY, documentId: 'doc-1' }
      });
      await controller.createSignatureRequest(req, makeRes());

      expect(DigitalSignatureService.createSignatureRequest).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: ATTACKER_COMPANY })
      );
    });
  });
});
