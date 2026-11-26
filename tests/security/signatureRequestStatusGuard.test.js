/**
 * Issue #981: digitalSignatureService.recordSignature has no request-status guard
 *
 * recordSignature only checked the individual signer's own status (to block that
 * one signer double-signing) and never looked at the overall request's status.
 * So once a request was declined by one party, cancelled or voided by an admin,
 * or expired by the sweep, every remaining signer could still submit a signature
 * — appending a 'signed' audit event after the terminal event, and (if that was
 * the last outstanding signer) flipping the dead request to 'completed'.
 *
 * recordDecline and sendReminder shared the identical gap on the same object, so
 * they are covered here too: a decline recorded against an already-cancelled or
 * already-completed request rewrites request.status back to 'declined'.
 *
 * These tests drive the real service against a mocked databaseAdapter and assert
 * on actual write attempts (findByIdAndUpdate call count), not just thrown
 * messages — a guard that threw but still wrote would fail these.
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

const DigitalSignatureService = require('../../services/digitalSignatureService');
const databaseAdapter = require('../../services/databaseAdapter');

// Every request status from which no further signing/declining may happen.
const TERMINAL_STATUSES = ['completed', 'declined', 'cancelled', 'voided', 'expired'];

// Statuses in which the request is genuinely still open for signatures.
const SIGNABLE_STATUSES = ['sent', 'in_progress'];

function requestInStatus(status, signerStatus = 'viewed') {
  return {
    _id: 'sig-981',
    signatureId: 'SIG-981',
    companyId: 'company-981',
    status,
    signers: [
      { email: 'first@example.com', name: 'First', status: 'signed', signedAt: new Date() },
      { email: 'second@example.com', name: 'Second', status: signerStatus }
    ],
    auditTrail: [
      { event: 'created', timestamp: new Date() },
      { event: 'sent', timestamp: new Date() }
    ]
  };
}

describe('Issue #981: signature request status guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Any write that slips past the guard resolves successfully, so a missing
    // guard shows up as an extra findByIdAndUpdate call, not as an error.
    databaseAdapter.findByIdAndUpdate.mockImplementation(async (_m, _id, update) => ({
      ...requestInStatus('sent'),
      ...update
    }));
  });

  describe('recordSignature refuses a request that is no longer signable', () => {
    TERMINAL_STATUSES.forEach((status) => {
      it(`rejects a signature on a '${status}' request and performs no write`, async () => {
        databaseAdapter.findById.mockResolvedValue(requestInStatus(status));

        await expect(DigitalSignatureService.recordSignature(
          'sig-981',
          'second@example.com',
          { signature: 'base64_sig', initials: 'SS' },
          '203.0.113.10',
          'Mozilla/5.0'
        )).rejects.toThrow(new RegExp(status));

        expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
      });
    });

    it('does not let the last outstanding signer flip a declined request to completed', async () => {
      // The core scenario from the issue: one party declined, the request is
      // dead, but the remaining signer submits and the old code would mark the
      // whole document fully executed.
      const declined = requestInStatus('declined');
      declined.signers[1].status = 'viewed';
      declined.auditTrail.push({ event: 'declined', timestamp: new Date(), signerEmail: 'first@example.com' });
      databaseAdapter.findById.mockResolvedValue(declined);

      await expect(DigitalSignatureService.recordSignature(
        'sig-981',
        'second@example.com',
        { signature: 'base64_sig' },
        '203.0.113.10',
        'Mozilla/5.0'
      )).rejects.toThrow();

      // Nothing was written at all, so status cannot have become 'completed'
      // and no 'signed'/'completed' audit event was appended after 'declined'.
      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    SIGNABLE_STATUSES.forEach((status) => {
      it(`still records a signature normally on a '${status}' request`, async () => {
        databaseAdapter.findById.mockResolvedValue(requestInStatus(status));

        const result = await DigitalSignatureService.recordSignature(
          'sig-981',
          'second@example.com',
          { signature: 'base64_sig' },
          '203.0.113.10',
          'Mozilla/5.0'
        );

        expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledTimes(1);
        const written = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
        expect(written.signers[1].status).toBe('signed');
        // Both signers are now signed, so the request legitimately completes.
        expect(written.status).toBe('completed');
        expect(result.status).toBe('completed');
      });
    });

    it('leaves the pre-existing per-signer double-sign guard intact', async () => {
      // Regression guard: the signer-level check must still fire even when the
      // request itself is in a signable status.
      databaseAdapter.findById.mockResolvedValue(requestInStatus('in_progress', 'signed'));

      await expect(DigitalSignatureService.recordSignature(
        'sig-981',
        'second@example.com',
        { signature: 'base64_sig' },
        '203.0.113.10',
        'Mozilla/5.0'
      )).rejects.toThrow('already signed by this signer');

      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('still allows signing a request whose status is absent (legacy rows)', async () => {
      // Guard is a deny-list of terminal states, not an allow-list, so rows
      // written before the status field was consistently populated keep working.
      const legacy = requestInStatus('sent');
      delete legacy.status;
      databaseAdapter.findById.mockResolvedValue(legacy);

      await DigitalSignatureService.recordSignature(
        'sig-981',
        'second@example.com',
        { signature: 'base64_sig' },
        '203.0.113.10',
        'Mozilla/5.0'
      );

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledTimes(1);
    });
  });

  describe('recordDecline refuses a request that is no longer actionable', () => {
    ['completed', 'cancelled', 'voided', 'expired'].forEach((status) => {
      it(`rejects a decline on a '${status}' request and performs no write`, async () => {
        databaseAdapter.findById.mockResolvedValue(requestInStatus(status));

        await expect(DigitalSignatureService.recordDecline(
          'sig-981',
          'second@example.com',
          'changed my mind',
          '203.0.113.10',
          'Mozilla/5.0'
        )).rejects.toThrow(new RegExp(status));

        expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
      });
    });

    it('does not let a late decline rewrite a completed request back to declined', async () => {
      databaseAdapter.findById.mockResolvedValue(requestInStatus('completed', 'signed'));

      await expect(DigitalSignatureService.recordDecline(
        'sig-981',
        'second@example.com',
        'too late',
        '203.0.113.10',
        'Mozilla/5.0'
      )).rejects.toThrow();

      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });

    it('still records a decline on an open request', async () => {
      databaseAdapter.findById.mockResolvedValue(requestInStatus('in_progress'));

      await DigitalSignatureService.recordDecline(
        'sig-981',
        'second@example.com',
        'not authorized',
        '203.0.113.10',
        'Mozilla/5.0'
      );

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledTimes(1);
      expect(databaseAdapter.findByIdAndUpdate.mock.calls[0][2].status).toBe('declined');
    });

    it('allows a second signer to decline an already-declined request without resetting it', async () => {
      // 'declined' is terminal for signing but a second decline is a harmless
      // no-op the caller should be told about rather than silently rewritten.
      databaseAdapter.findById.mockResolvedValue(requestInStatus('declined'));

      await expect(DigitalSignatureService.recordDecline(
        'sig-981',
        'second@example.com',
        'also declining',
        '203.0.113.10',
        'Mozilla/5.0'
      )).rejects.toThrow(/declined/);

      expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('sendReminder refuses a request that is no longer signable', () => {
    TERMINAL_STATUSES.forEach((status) => {
      it(`rejects a reminder on a '${status}' request and performs no write`, async () => {
        databaseAdapter.findById.mockResolvedValue(requestInStatus(status));

        await expect(DigitalSignatureService.sendReminder(
          'sig-981',
          'second@example.com',
          'user-981'
        )).rejects.toThrow(new RegExp(status));

        expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
      });
    });

    it('still sends a reminder on an open request', async () => {
      databaseAdapter.findById.mockResolvedValue(requestInStatus('sent'));

      await DigitalSignatureService.sendReminder('sig-981', 'second@example.com', 'user-981');

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledTimes(1);
      expect(databaseAdapter.findByIdAndUpdate.mock.calls[0][2].signers[1].remindersSent).toBe(1);
    });
  });
});

/**
 * End-to-end through the HTTP handler with the REAL service wired in (the
 * existing #954 ownership suite mocks the service out, so it cannot observe
 * this guard). Proves the refusal reaches the caller as an error response and
 * that no write was attempted, for a caller who legitimately owns the record.
 */
describe('Issue #981: status guard surfaces through digitalSignatureController', () => {
  const controller = require('../../controllers/digitalSignatureController');

  const OWNER_COMPANY = 'company-981';

  const makeRes = () => ({
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis()
  });

  const makeReq = (body) => ({
    params: { id: 'sig-981' },
    query: {},
    body,
    ip: '203.0.113.10',
    headers: { 'user-agent': 'jest' },
    // Owner of the record, so the #954 ownership check passes and the only
    // thing that can stop the write is the #981 status guard.
    user: { _id: 'user-981', userId: 'user-981', role: 'founder', companyId: OWNER_COMPANY }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({});
  });

  it('POST /:id/sign on a cancelled request errors and writes nothing', async () => {
    databaseAdapter.findById.mockResolvedValue(requestInStatus('cancelled'));

    const res = makeRes();
    await controller.recordSignature(
      makeReq({ signerEmail: 'second@example.com', signatureData: { signature: 'base64_sig' } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining('cancelled') })
    );
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('POST /:id/sign on an expired request errors and writes nothing', async () => {
    databaseAdapter.findById.mockResolvedValue(requestInStatus('expired'));

    const res = makeRes();
    await controller.recordSignature(
      makeReq({ signerEmail: 'second@example.com', signatureData: { signature: 'base64_sig' } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('POST /:id/sign on an open request still succeeds for the owner', async () => {
    databaseAdapter.findById.mockResolvedValue(requestInStatus('in_progress'));

    const res = makeRes();
    await controller.recordSignature(
      makeReq({ signerEmail: 'second@example.com', signatureData: { signature: 'base64_sig' } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledTimes(1);
  });

  it('POST /:id/decline on a voided request errors and writes nothing', async () => {
    databaseAdapter.findById.mockResolvedValue(requestInStatus('voided'));

    const res = makeRes();
    await controller.recordDecline(
      makeReq({ signerEmail: 'second@example.com', reason: 'too late' }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('POST /:id/reminder on a declined request errors and writes nothing', async () => {
    databaseAdapter.findById.mockResolvedValue(requestInStatus('declined'));

    const res = makeRes();
    await controller.sendReminder(makeReq({ signerEmail: 'second@example.com' }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});
