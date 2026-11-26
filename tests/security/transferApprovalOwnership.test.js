/**
 * Issue #949: controllers/transferApprovalController.js had zero `req.user`
 * references in the entire file. Three compounding defects:
 *
 *   1. No company-ownership check on any by-ID handler. Every one fetched or
 *      acted purely on the `requestId` path param.
 *   2. `approverId` and `approverRole` were read straight out of `req.body`,
 *      so the *approver identity and role were self-asserted by the caller*.
 *      Any caller could approve, reject or request-changes on any company's
 *      securities transfer while claiming to be any approver with any role.
 *   3. `getTransferRequestsByCompany` took `companyId` from `req.params`, and
 *      `createTransferRequest`/`updateTransferRequest` passed `req.body`
 *      through unfiltered, so tenancy was payload-driven on the write paths.
 *
 * Plus the #979 class: `findOne('TransferRequest', { requestId })` with no
 * exact-match re-check, on an 8-hex-char business id under ZeroDB's substring
 * matching.
 *
 * The controller is NOT mounted on any route (verified: zero references to it
 * in routes/ or app.js), so none of this was live. These tests exist so that
 * whoever wires it up inherits the checks rather than the holes — and so the
 * absence of a route cannot be mistaken for the absence of a problem.
 *
 * Every assertion here checks that the SERVICE WAS NOT CALLED, not merely that
 * the response was a 403/404. A handler that answers 404 after having already
 * approved a transfer has still approved it.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/transferApprovalService');
jest.mock('../../services/databaseAdapter');

const httpMocks = require('node-mocks-http');
const TransferApprovalService = require('../../services/transferApprovalService');
const databaseAdapter = require('../../services/databaseAdapter');
const controller = require('../../controllers/transferApprovalController');

const OWN_COMPANY = 'COMP-OWN';
const OTHER_COMPANY = 'COMP-OTHER';

/** A caller who legitimately belongs to OWN_COMPANY. */
const owner = { userId: 'user-own', _id: 'user-own', role: 'admin', companyId: OWN_COMPANY };
/** Same role, different tenant — the attacker in every cross-tenant case. */
const outsider = { userId: 'user-other', _id: 'user-other', role: 'admin', companyId: OTHER_COMPANY };
/** Platform role: may legitimately act across companies (#1007 — not plain `admin`). */
const superAdmin = { userId: 'user-super', _id: 'user-super', role: 'super_admin', companyId: OWN_COMPANY };
/** A token with no company scope at all — the platform really mints these (#996/#1033). */
const scopeless = { userId: 'user-nos', _id: 'user-nos', role: 'admin', companyId: null };

const REQUEST_ID = 'TR-A1B2C3D4';

const ownRequest = {
  _id: 'row-own',
  row_id: 'row-own',
  requestId: REQUEST_ID,
  companyId: OWN_COMPANY,
  status: 'under_review',
  numberOfShares: 100,
  pricePerShare: 10,
};

/**
 * A request owned by OWN_COMPANY — i.e. foreign *to the outsider*, who belongs
 * to OTHER_COMPANY. The attacker in the cross-tenant cases is always
 * `outsider`, so the victim row must carry OWN_COMPANY.
 */
const foreignRequest = {
  _id: 'row-foreign',
  row_id: 'row-foreign',
  requestId: REQUEST_ID,
  companyId: OWN_COMPANY,
  status: 'under_review',
  numberOfShares: 100,
  pricePerShare: 10,
};

function build(user, { params = {}, body = {}, query = {} } = {}) {
  const req = httpMocks.createRequest({ params, body, query });
  req.user = user;
  return { req, res: httpMocks.createResponse() };
}

/** Make every read path return `record` (or nothing), consistently. */
function stubStore(record) {
  const rows = record ? [record] : [];
  databaseAdapter.findOne.mockResolvedValue(record || null);
  databaseAdapter.find.mockResolvedValue(rows);
  databaseAdapter.findById.mockResolvedValue(record || null);
  databaseAdapter.findByIdAndUpdate.mockResolvedValue(record || null);
  databaseAdapter.findByIdAndDelete.mockResolvedValue(record || null);
  TransferApprovalService.getTransferRequest.mockResolvedValue(record || null);
}

/** Every service method that performs an action, for not-called assertions. */
const ACTING_METHODS = [
  'approveTransfer',
  'rejectTransfer',
  'requestChanges',
  'executeTransfer',
  'submitForApproval',
  'cancelTransferRequest',
  'updateRofrStatus',
  'checkRofrEligibility',
  'getApprovalHistory',
  'getTransferRequestsByCompany',
  'createTransferRequest',
];

function expectNothingActed() {
  for (const m of ACTING_METHODS) {
    if (TransferApprovalService[m]) {
      expect(TransferApprovalService[m]).not.toHaveBeenCalled();
    }
  }
  expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  expect(databaseAdapter.create).not.toHaveBeenCalled();
}

beforeEach(() => {
  jest.clearAllMocks();
  for (const m of ACTING_METHODS) {
    if (TransferApprovalService[m]?.mockResolvedValue) {
      TransferApprovalService[m].mockResolvedValue({ ok: true });
    }
  }
  databaseAdapter.create.mockResolvedValue({ row_id: 'new-row' });
});

describe('#949 transfer approval — company ownership on by-ID handlers', () => {
  // Each entry: handler, the params it needs, and the body it needs.
  const byIdHandlers = [
    ['getTransferRequest', {}],
    ['updateTransferRequest', { numberOfShares: 50 }],
    ['deleteTransferRequest', {}],
    ['submitForApproval', {}],
    ['approveTransfer', { comments: 'lgtm' }],
    ['rejectTransfer', { rejectionReason: 'no' }],
    ['requestChanges', { comments: 'fix this' }],
    ['executeTransfer', {}],
    ['checkRofrEligibility', {}],
    ['getApprovalHistory', {}],
    ['cancelTransferRequest', {}],
    ['updateRofrStatus', { rofrStatus: 'waived' }],
  ];

  describe.each(byIdHandlers)('%s', (handlerName, body) => {
    it('refuses a transfer request owned by another company, and does not act', async () => {
      stubStore(foreignRequest);
      const { req, res } = build(outsider, { params: { requestId: REQUEST_ID }, body });

      await controller[handlerName](req, res);

      expect([403, 404]).toContain(res.statusCode);
      expectNothingActed();
    });

    it('allows the owning company', async () => {
      // pending is accepted by update/delete; under_review by the approval paths.
      stubStore({ ...ownRequest, status: 'pending' });
      const { req, res } = build(owner, { params: { requestId: REQUEST_ID }, body });

      await controller[handlerName](req, res);

      expect(res.statusCode).toBeLessThan(400);
    });

    it('404s rather than 403s when the request does not exist (no id enumeration)', async () => {
      stubStore(null);
      const { req, res } = build(owner, { params: { requestId: 'TR-NOPE1234' }, body });

      await controller[handlerName](req, res);

      expect(res.statusCode).toBe(404);
      expectNothingActed();
    });

    it('lets super_admin act across companies', async () => {
      // superAdmin's own company is OWN_COMPANY, so the row must be in
      // OTHER_COMPANY for this to actually exercise the cross-company path.
      stubStore({ ...ownRequest, companyId: OTHER_COMPANY, status: 'pending' });
      const { req, res } = build(superAdmin, { params: { requestId: REQUEST_ID }, body });

      await controller[handlerName](req, res);

      expect(res.statusCode).toBeLessThan(400);
    });

    it('refuses a scopeless token (#970: indeterminable scope denies)', async () => {
      stubStore(foreignRequest);
      const { req, res } = build(scopeless, { params: { requestId: REQUEST_ID }, body });

      await controller[handlerName](req, res);

      expect([403, 404]).toContain(res.statusCode);
      expectNothingActed();
    });
  });
});

describe('#949 approver identity is derived from the token, never the body', () => {
  const approvalHandlers = [
    ['approveTransfer', 'approveTransfer'],
    ['rejectTransfer', 'rejectTransfer'],
    ['requestChanges', 'requestChanges'],
  ];

  describe.each(approvalHandlers)('%s', (handlerName, serviceMethod) => {
    it('ignores a client-supplied approverId and approverRole', async () => {
      stubStore(ownRequest);
      const { req, res } = build(owner, {
        params: { requestId: REQUEST_ID },
        body: {
          // The impersonation attempt: claim to be someone else, with a role
          // the caller does not hold.
          approverId: 'ceo-of-another-company',
          approverRole: 'super_admin',
          comments: 'approved by me, honest',
          rejectionReason: 'x',
        },
      });

      await controller[handlerName](req, res);

      expect(TransferApprovalService[serviceMethod]).toHaveBeenCalledTimes(1);
      const passed = TransferApprovalService[serviceMethod].mock.calls[0][0];
      expect(passed.approverId).toBe(owner.userId);
      expect(passed.approverRole).toBe(owner.role);
      expect(passed.approverId).not.toBe('ceo-of-another-company');
      expect(passed.approverRole).not.toBe('super_admin');
    });

    it('records the real caller when the body names nobody', async () => {
      stubStore(ownRequest);
      const { req, res } = build(owner, {
        params: { requestId: REQUEST_ID },
        body: { comments: 'ok', rejectionReason: 'x' },
      });

      await controller[handlerName](req, res);

      const passed = TransferApprovalService[serviceMethod].mock.calls[0][0];
      expect(passed.approverId).toBe(owner.userId);
      expect(passed.approverRole).toBe(owner.role);
    });
  });

  it('cancelTransferRequest takes the canceller from the token, not req.body.userId', async () => {
    stubStore(ownRequest);
    const { req, res } = build(owner, {
      params: { requestId: REQUEST_ID },
      body: { userId: 'somebody-else' },
    });

    await controller.cancelTransferRequest(req, res);

    expect(TransferApprovalService.cancelTransferRequest).toHaveBeenCalledWith(
      REQUEST_ID,
      owner.userId
    );
  });
});

describe('#949 company-scoped listing', () => {
  it('ignores a companyId path param naming another company', async () => {
    const { req, res } = build(owner, { params: { companyId: OTHER_COMPANY } });

    await controller.getTransferRequestsByCompany(req, res);

    expect(TransferApprovalService.getTransferRequestsByCompany).toHaveBeenCalledWith(
      OWN_COMPANY,
      expect.any(Object)
    );
  });

  it('lets super_admin list another company', async () => {
    const { req, res } = build(superAdmin, { params: { companyId: OTHER_COMPANY } });

    await controller.getTransferRequestsByCompany(req, res);

    expect(TransferApprovalService.getTransferRequestsByCompany).toHaveBeenCalledWith(
      OTHER_COMPANY,
      expect.any(Object)
    );
  });

  it('refuses a scopeless caller rather than listing every tenant', async () => {
    const { req, res } = build(scopeless, { params: { companyId: OTHER_COMPANY } });

    await controller.getTransferRequestsByCompany(req, res);

    expect(res.statusCode).toBe(403);
    expect(TransferApprovalService.getTransferRequestsByCompany).not.toHaveBeenCalled();
  });

  // The path param is surfaced into req.query so resolveTargetCompanyId can see
  // it without the shared helper learning about req.params. That shim must not
  // become a way for a NON-platform caller to name a company — these two cases
  // pin that, since the shim is the one place where a path value reaches a code
  // path that honours client-named companies.
  it('a plain admin cannot use the path param, even via the query shim', async () => {
    const { req, res } = build(owner, { params: { companyId: OTHER_COMPANY } });

    await controller.getTransferRequestsByCompany(req, res);

    expect(TransferApprovalService.getTransferRequestsByCompany).toHaveBeenCalledWith(
      OWN_COMPANY,
      expect.any(Object)
    );
  });

  it.each(['company_id', 'ownerCompany', 'ownerCompanyId', 'parentCompanyId', 'ParentCompanyID'])(
    'a plain admin cannot name a company via the %s alias either',
    async (alias) => {
      const { req, res } = build(owner, {
        params: { companyId: OWN_COMPANY },
        query: { [alias]: OTHER_COMPANY },
      });

      await controller.getTransferRequestsByCompany(req, res);

      expect(TransferApprovalService.getTransferRequestsByCompany).toHaveBeenCalledWith(
        OWN_COMPANY,
        expect.any(Object)
      );
    }
  );

  it('does not leak the injected companyId into the forwarded filters', async () => {
    const { req, res } = build(owner, { params: { companyId: OWN_COMPANY } });

    await controller.getTransferRequestsByCompany(req, res);

    const filters = TransferApprovalService.getTransferRequestsByCompany.mock.calls[0][1];
    expect(filters.companyId).toBeUndefined();
  });

  it('still forwards the query filters', async () => {
    const { req, res } = build(owner, {
      params: { companyId: OWN_COMPANY },
      query: { status: 'pending', sellerId: 's1', buyerId: 'b1' },
    });

    await controller.getTransferRequestsByCompany(req, res);

    expect(TransferApprovalService.getTransferRequestsByCompany).toHaveBeenCalledWith(
      OWN_COMPANY,
      { status: 'pending', sellerId: 's1', buyerId: 'b1' }
    );
  });
});

describe('#949 create does not take tenancy from the payload', () => {
  it('pins companyId to the caller, ignoring the body', async () => {
    const { req, res } = build(owner, {
      body: { companyId: OTHER_COMPANY, sellerId: 's', buyerId: 'b', numberOfShares: 5, pricePerShare: 2 },
    });

    await controller.createTransferRequest(req, res);

    const passed = TransferApprovalService.createTransferRequest.mock.calls[0][0];
    expect(passed.companyId).toBe(OWN_COMPANY);
  });

  it('strips tenancy aliases so no second company field survives (#1161)', async () => {
    const { req, res } = build(owner, {
      body: {
        companyId: OTHER_COMPANY,
        company_id: OTHER_COMPANY,
        ownerCompany: OTHER_COMPANY,
        ownerCompanyId: OTHER_COMPANY,
        parentCompanyId: OTHER_COMPANY,
        ParentCompanyID: OTHER_COMPANY,
        sellerId: 's',
      },
    });

    await controller.createTransferRequest(req, res);

    const passed = TransferApprovalService.createTransferRequest.mock.calls[0][0];
    expect(passed.companyId).toBe(OWN_COMPANY);
    for (const alias of ['company_id', 'ownerCompany', 'ownerCompanyId', 'parentCompanyId', 'ParentCompanyID']) {
      expect(passed[alias]).toBeUndefined();
    }
  });

  it('records createdBy from the token, not the body', async () => {
    const { req, res } = build(owner, { body: { createdBy: 'not-me', sellerId: 's' } });

    await controller.createTransferRequest(req, res);

    const passed = TransferApprovalService.createTransferRequest.mock.calls[0][0];
    expect(passed.createdBy).toBe(owner.userId);
  });

  it('refuses a scopeless caller rather than letting the body choose', async () => {
    const { req, res } = build(scopeless, { body: { companyId: OTHER_COMPANY, sellerId: 's' } });

    await controller.createTransferRequest(req, res);

    expect(res.statusCode).toBe(403);
    expect(TransferApprovalService.createTransferRequest).not.toHaveBeenCalled();
  });

  it('keeps non-tenancy fields intact', async () => {
    const { req, res } = build(owner, {
      body: { sellerId: 's1', buyerId: 'b1', numberOfShares: 42, pricePerShare: 7, notes: 'n' },
    });

    await controller.createTransferRequest(req, res);

    const passed = TransferApprovalService.createTransferRequest.mock.calls[0][0];
    expect(passed).toMatchObject({ sellerId: 's1', buyerId: 'b1', numberOfShares: 42, pricePerShare: 7, notes: 'n' });
  });
});

describe('#949 update does not allow company reassignment', () => {
  it('strips companyId and its aliases from the update payload', async () => {
    stubStore({ ...ownRequest, status: 'pending' });
    const { req, res } = build(owner, {
      params: { requestId: REQUEST_ID },
      body: { companyId: OTHER_COMPANY, ownerCompanyId: OTHER_COMPANY, notes: 'edited' },
    });

    await controller.updateTransferRequest(req, res);

    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledTimes(1);
    const update = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
    expect(update.companyId).toBeUndefined();
    expect(update.ownerCompanyId).toBeUndefined();
    expect(update.notes).toBe('edited');
  });

  it('still recalculates totalAmount', async () => {
    stubStore({ ...ownRequest, status: 'pending' });
    const { req, res } = build(owner, {
      params: { requestId: REQUEST_ID },
      body: { numberOfShares: 20, pricePerShare: 5 },
    });

    await controller.updateTransferRequest(req, res);

    const update = databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
    expect(update.totalAmount).toBe(100);
  });

  it('keeps refusing a non-pending request', async () => {
    stubStore({ ...ownRequest, status: 'approved' });
    const { req, res } = build(owner, { params: { requestId: REQUEST_ID }, body: { notes: 'x' } });

    await controller.updateTransferRequest(req, res);

    expect(res.statusCode).toBe(400);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});

describe('#949 exact-match id resolution (#979 substring class)', () => {
  it('does not act on a row whose requestId merely contains the requested one', async () => {
    // ZeroDB substring matching: asking for TR-A1B2C3D4 can return
    // TR-A1B2C3D4E5 — a different request, in a different company.
    const nearMiss = { ...foreignRequest, requestId: `${REQUEST_ID}E5` };
    databaseAdapter.findOne.mockResolvedValue(nearMiss);
    databaseAdapter.find.mockResolvedValue([nearMiss]);
    databaseAdapter.findById.mockResolvedValue(nearMiss);
    TransferApprovalService.getTransferRequest.mockResolvedValue(nearMiss);

    const { req, res } = build(owner, { params: { requestId: REQUEST_ID } });

    await controller.deleteTransferRequest(req, res);

    expect(res.statusCode).toBe(404);
    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('picks the exact match when it is not first in the result set', async () => {
    const nearMiss = { ...foreignRequest, requestId: `${REQUEST_ID}E5` };
    const exact = { ...ownRequest, status: 'pending' };
    databaseAdapter.findOne.mockResolvedValue(nearMiss);
    databaseAdapter.find.mockResolvedValue([nearMiss, exact]);

    const { req, res } = build(owner, { params: { requestId: REQUEST_ID } });

    await controller.deleteTransferRequest(req, res);

    expect(res.statusCode).toBe(200);
    expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalledWith('TransferRequest', 'row-own');
  });

  it('addresses the row by row_id, not _id (ZeroDB rows have no _id)', async () => {
    const zerodbRow = { row_id: 'zrow-1', requestId: REQUEST_ID, companyId: OWN_COMPANY, status: 'pending' };
    databaseAdapter.findOne.mockResolvedValue(zerodbRow);
    databaseAdapter.find.mockResolvedValue([zerodbRow]);

    const { req, res } = build(owner, { params: { requestId: REQUEST_ID }, body: { notes: 'n' } });

    await controller.updateTransferRequest(req, res);

    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
      'TransferRequest',
      'zrow-1',
      expect.any(Object),
      expect.any(Object)
    );
  });
});

describe('#949 the controller consults req.user at all', () => {
  it('references req.user somewhere in the file (the original defect was zero references)', () => {
    const fs = require('fs');
    const src = fs.readFileSync(
      require.resolve('../../controllers/transferApprovalController'),
      'utf8'
    );
    expect(src).toMatch(/req\.user/);
  });

  it('imports the shared companyScope helpers rather than reimplementing them', () => {
    const fs = require('fs');
    const src = fs.readFileSync(
      require.resolve('../../controllers/transferApprovalController'),
      'utf8'
    );
    expect(src).toMatch(/companyScope/);
  });
});
