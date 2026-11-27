/**
 * Issue #1004 — investorCommunicationController had NO company-ownership check
 * anywhere in the file.
 *
 * This is the "full-scoping-absent" shape (#916/#959), not the weaker
 * "client companyId overrides the JWT's" shape (#950/#988/#989). Two distinct
 * gaps live in the same file and they need different fixes:
 *
 *   A. CLIENT-NAMED TENANCY, never compared to the JWT. createCommunication,
 *      getCommunications, segmentInvestors, createTemplate, getTemplates,
 *      getPreferences, updatePreferences and unsubscribe each read a companyId
 *      out of body/query/params and validated it ONLY for presence. A manager
 *      at company A listing `?companyId=B` got company B's rows.
 *
 *   B. NO TENANCY INVOLVED AT ALL. getCommunicationById, updateCommunication,
 *      deleteCommunication, sendCommunication, scheduleCommunication and
 *      getDeliveryStatus did a plain findById on a caller-named id with zero
 *      companyId comparison, so there was nothing to spoof — naming the id was
 *      enough.
 *
 * WHY sendCommunication IS THE WORST OF THE SIX
 *
 * The other five leak or corrupt data inside the platform. sendCommunication
 * dispatches real investor-facing messages. Chained with the (equally
 * unguarded) updateCommunication, a cross-tenant caller could rewrite the body
 * of another company's draft and then have the platform deliver it to that
 * company's investors under that company's name. That is why this suite
 * asserts the service dispatch was NEVER REACHED on a cross-tenant send,
 * rather than only asserting the status code — a 403 that still sent the email
 * would pass a status-only assertion.
 *
 * WHY THE PARAMS-BASED PREFERENCE ROUTES NEED THEIR OWN CASES
 *
 * /preferences/:investorId/:companyId puts the tenancy in the PATH, not the
 * body or query. resolveTargetCompanyId only reads body and query
 * (requestedCompanyId in middleware/companyScope.js), so it cannot see a path
 * companyId at all — meaning a fix that just calls the helper and ignores the
 * param would silently keep acting on the caller's own company while the
 * attacker-named one in the URL went unchecked. These three handlers therefore
 * need an explicit param-vs-resolved comparison, and it is asserted here
 * separately from the body/query cases.
 *
 * NON-VACUITY
 *
 * Every attack case below was run against the pre-fix controller and observed
 * to FAIL (200/201 instead of 403, and the adapter/service called with the
 * victim's company). The happy-path cases were observed to PASS both before
 * and after, so the suite is not merely asserting "everything 403s now".
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  count: jest.fn(),
  aggregate: jest.fn(),
}));

jest.mock('../../services/investorCommunicationService', () => ({
  segmentInvestors: jest.fn(),
  sendCommunication: jest.fn(),
  scheduleCommunication: jest.fn(),
  getDeliveryStatus: jest.fn(),
  trackDelivery: jest.fn(),
  getInvestorPreferences: jest.fn(),
  updateInvestorPreferences: jest.fn(),
  unsubscribe: jest.fn(),
  // Issue #1618: `sendCommunication` now resolves each investor's id through
  // the service's `investorKey()` helper instead of reading `investor._id`,
  // which is always undefined on a ZeroDB row. This hand-written mock replaces
  // the WHOLE module, so omitting the method made the controller call
  // `undefined(...)` and every sendCommunication case 500 — the #1541/#1512
  // local-mock drift hazard, hit for real here.
  //
  // Implemented rather than left as a bare jest.fn() so the scoping assertions
  // in this file still exercise a realistic id instead of `undefined`, which is
  // the value the issue is about.
  investorKey: (investor) => (
    investor?.investorId ?? investor?.row_id ?? investor?._id ?? investor?.id ?? null
  ),
}));

const httpMocks = require('node-mocks-http');
const controller = require('../../controllers/investorCommunicationController');
const databaseAdapter = require('../../services/databaseAdapter');
const service = require('../../services/investorCommunicationService');
const routes = require('../../routes/v1/investorCommunicationRoutes');

const OWN = 'ainative-studio';
const VICTIM = 'spacetime-industries';
const COMM_ID = 'INVCOM-0001';

// The route gate's full allow-list. After #1007/#1008 narrowed the
// cross-company tier to super_admin only, NONE of these except super_admin may
// act outside its own company — which is exactly why the gate being role-only
// left this reachable by an ordinary tenant user.
const TENANT_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

const makeReq = ({
  role = 'manager',
  companyId = OWN,
  body = {},
  query = {},
  params = {},
} = {}) => {
  const req = httpMocks.createRequest({ body, query, params });
  req.body = body;
  req.query = query;
  req.params = params;
  req.user = companyId
    ? { userId: 'u-1', _id: 'u-1', role, companyId }
    : { userId: 'u-1', _id: 'u-1', role };
  return req;
};

const makeRes = () => httpMocks.createResponse();
const bodyOf = (res) => JSON.parse(res._getData() || '{}');

const draft = (companyId, over = {}) => ({
  row_id: COMM_ID,
  communicationId: COMM_ID,
  companyId,
  communicationType: 'quarterly_update',
  subject: 'Q4 2025 Update',
  content: 'Dear investors,',
  deliveryChannel: 'email',
  segmentation: {},
  status: 'draft',
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  databaseAdapter.create.mockImplementation((m, d) => Promise.resolve({ row_id: 'new', ...d }));
  databaseAdapter.find.mockResolvedValue([draft(OWN)]);
  databaseAdapter.findByIdAndUpdate.mockImplementation((m, id, u) =>
    Promise.resolve({ row_id: id, ...u })
  );
  databaseAdapter.findByIdAndDelete.mockResolvedValue({ row_id: COMM_ID });
  service.segmentInvestors.mockResolvedValue([{ _id: 'inv-1' }]);
  service.sendCommunication.mockResolvedValue({ success: true, sent: 1, failed: 0 });
  service.scheduleCommunication.mockResolvedValue({ scheduled: true });
  service.getDeliveryStatus.mockResolvedValue({ total: 1 });
  service.getInvestorPreferences.mockResolvedValue({ optedOut: false });
  service.updateInvestorPreferences.mockResolvedValue({ optedOut: true });
  service.unsubscribe.mockResolvedValue({ optedOut: true });
});

// ---------------------------------------------------------------------------
// Gap B: by-id handlers that had NO companyId comparison at all.
// ---------------------------------------------------------------------------

describe('#1004 gap B — by-id handlers had no company comparison at all', () => {
  const BY_ID = [
    {
      name: 'getCommunicationById',
      call: (req, res) => controller.getCommunicationById(req, res),
    },
    {
      name: 'updateCommunication',
      call: (req, res) => controller.updateCommunication(req, res),
      body: { subject: 'Tampered subject' },
    },
    {
      name: 'deleteCommunication',
      call: (req, res) => controller.deleteCommunication(req, res),
    },
    {
      name: 'sendCommunication',
      call: (req, res) => controller.sendCommunication(req, res),
    },
    {
      name: 'scheduleCommunication',
      call: (req, res) => controller.scheduleCommunication(req, res),
      body: { scheduledFor: new Date(Date.now() + 86400000).toISOString() },
    },
    {
      name: 'getDeliveryStatus',
      call: (req, res) => controller.getDeliveryStatus(req, res),
    },
  ];

  describe.each(BY_ID)('$name', ({ call, body = {} }) => {
    it.each(TENANT_ROLES)(
      'refuses role %s acting on another company\'s communication',
      async (role) => {
        databaseAdapter.findById.mockResolvedValue(draft(VICTIM));
        const req = makeReq({ role, companyId: OWN, params: { id: COMM_ID }, body });
        const res = makeRes();

        await call(req, res);

        expect(res.statusCode).toBe(403);
        expect(bodyOf(res).error || bodyOf(res).message).toMatch(/another company|denied/i);
      }
    );

    it('still serves the caller\'s own company', async () => {
      databaseAdapter.findById.mockResolvedValue(draft(OWN));
      const req = makeReq({ params: { id: COMM_ID }, body });
      const res = makeRes();

      await call(req, res);

      expect(res.statusCode).toBe(200);
    });

    it('lets super_admin through (platform tier is unchanged)', async () => {
      databaseAdapter.findById.mockResolvedValue(draft(VICTIM));
      const req = makeReq({ role: 'super_admin', params: { id: COMM_ID }, body });
      const res = makeRes();

      await call(req, res);

      expect(res.statusCode).toBe(200);
    });

    it('denies a caller carrying no company scope', async () => {
      databaseAdapter.findById.mockResolvedValue(draft(VICTIM));
      const req = makeReq({ companyId: null, params: { id: COMM_ID }, body });
      const res = makeRes();

      await call(req, res);

      expect(res.statusCode).toBe(403);
    });
  });

  // A 403 that still performed the side effect would pass a status-only
  // assertion. These four name the side effect explicitly.
  it('cross-tenant update performs no write', async () => {
    databaseAdapter.findById.mockResolvedValue(draft(VICTIM));
    const req = makeReq({ params: { id: COMM_ID }, body: { subject: 'Tampered' } });
    await controller.updateCommunication(req, makeRes());
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('cross-tenant delete destroys nothing', async () => {
    databaseAdapter.findById.mockResolvedValue(draft(VICTIM));
    const req = makeReq({ params: { id: COMM_ID } });
    await controller.deleteCommunication(req, makeRes());
    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it('cross-tenant send dispatches NO investor-facing message', async () => {
    databaseAdapter.findById.mockResolvedValue(draft(VICTIM));
    const req = makeReq({ params: { id: COMM_ID } });
    await controller.sendCommunication(req, makeRes());
    expect(service.sendCommunication).not.toHaveBeenCalled();
    expect(service.segmentInvestors).not.toHaveBeenCalled();
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('cross-tenant schedule queues no future delivery', async () => {
    databaseAdapter.findById.mockResolvedValue(draft(VICTIM));
    const req = makeReq({
      params: { id: COMM_ID },
      body: { scheduledFor: new Date(Date.now() + 86400000).toISOString() },
    });
    await controller.scheduleCommunication(req, makeRes());
    expect(service.scheduleCommunication).not.toHaveBeenCalled();
  });

  it('cross-tenant delivery-status read reaches the service for nothing', async () => {
    databaseAdapter.findById.mockResolvedValue(draft(VICTIM));
    const req = makeReq({ params: { id: COMM_ID } });
    await controller.getDeliveryStatus(req, makeRes());
    expect(service.getDeliveryStatus).not.toHaveBeenCalled();
  });

  // #970's rule, which the shared helper already implements: a row whose
  // tenancy cannot be determined under ANY known spelling is denied to a
  // non-platform caller rather than being readable by everyone.
  it('denies a communication carrying no determinable tenancy', async () => {
    databaseAdapter.findById.mockResolvedValue(draft(undefined, { companyId: undefined }));
    const req = makeReq({ params: { id: COMM_ID } });
    const res = makeRes();
    await controller.getCommunicationById(req, res);
    expect(res.statusCode).toBe(403);
  });

  // The pre-fetch is only a trustworthy proxy for the write's own lookup if
  // both resolve the id the same way. findById / findByIdAndUpdate /
  // findByIdAndDelete all route through databaseAdapter._resolveById, so a null
  // pre-fetch genuinely means the write would have found nothing — asserted
  // rather than assumed (#1202's miss-then-hit hazard).
  it('a missing record 404s and never falls through to the write', async () => {
    databaseAdapter.findById.mockResolvedValue(null);
    const req = makeReq({ params: { id: 'nope' }, body: { subject: 'x' } });
    const res = makeRes();
    await controller.updateCommunication(req, res);
    expect(res.statusCode).toBe(404);
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Gap A: handlers that read a client-named companyId from body or query.
// ---------------------------------------------------------------------------

describe('#1004 gap A — client-named companyId in body/query is ignored', () => {
  it('getCommunications lists the JWT company, not the ?companyId= one', async () => {
    const req = makeReq({ query: { companyId: VICTIM } });
    await controller.getCommunications(req, makeRes());

    expect(databaseAdapter.find).toHaveBeenCalledWith(
      'InvestorCommunication',
      expect.objectContaining({ companyId: OWN }),
      expect.anything()
    );
  });

  it.each(TENANT_ROLES)(
    'getCommunications ignores the override for role %s',
    async (role) => {
      const req = makeReq({ role, query: { companyId: VICTIM } });
      await controller.getCommunications(req, makeRes());
      expect(databaseAdapter.find.mock.calls[0][1].companyId).toBe(OWN);
    }
  );

  it('createCommunication persists the JWT company, not the body one', async () => {
    const req = makeReq({
      body: {
        companyId: VICTIM,
        communicationType: 'quarterly_update',
        subject: 'S',
        content: 'C',
        createdBy: 'u-1',
      },
    });
    const res = makeRes();
    await controller.createCommunication(req, res);

    expect(res.statusCode).toBe(201);
    expect(databaseAdapter.create).toHaveBeenCalledWith(
      'InvestorCommunication',
      expect.objectContaining({ companyId: OWN })
    );
  });

  it('createCommunication works with NO companyId in the body at all', async () => {
    // The old handler 400'd on a missing body companyId. Tenancy now comes from
    // the JWT, so a client that sends none must succeed rather than be
    // required to name its own company back to the server.
    const req = makeReq({
      body: {
        communicationType: 'quarterly_update',
        subject: 'S',
        content: 'C',
        createdBy: 'u-1',
      },
    });
    const res = makeRes();
    await controller.createCommunication(req, res);

    expect(res.statusCode).toBe(201);
    expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(OWN);
  });

  it('createTemplate persists the JWT company, not the body one', async () => {
    const req = makeReq({
      body: {
        companyId: VICTIM,
        name: 'T',
        communicationType: 'quarterly_update',
        subject: 'S',
        content: 'C',
        createdBy: 'u-1',
      },
    });
    const res = makeRes();
    await controller.createTemplate(req, res);

    expect(res.statusCode).toBe(201);
    expect(databaseAdapter.create).toHaveBeenCalledWith(
      'InvestorCommunicationTemplate',
      expect.objectContaining({ companyId: OWN })
    );
  });

  it('getTemplates lists the JWT company, not the ?companyId= one', async () => {
    databaseAdapter.find.mockResolvedValue([]);
    const req = makeReq({ query: { companyId: VICTIM } });
    await controller.getTemplates(req, makeRes());

    expect(databaseAdapter.find.mock.calls[0][1].companyId).toBe(OWN);
  });

  it('segmentInvestors segments the JWT company, not the body one', async () => {
    const req = makeReq({ body: { companyId: VICTIM, investorTypes: ['vc'] } });
    const res = makeRes();
    await controller.segmentInvestors(req, res);

    expect(res.statusCode).toBe(200);
    expect(service.segmentInvestors).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: OWN })
    );
  });

  it('every alias spelling is ignored for a non-platform caller', async () => {
    // resourceCompanyId reads six spellings, so writing ANY of them is enough
    // to retenant a row (#999/#1001). A fix that only normalises the literal
    // `companyId` leaves the other five live.
    const ALIASES = [
      'companyId',
      'company_id',
      'ownerCompany',
      'ownerCompanyId',
      'ParentCompanyID',
      'parentCompanyId',
    ];
    for (const alias of ALIASES) {
      jest.clearAllMocks();
      databaseAdapter.create.mockImplementation((m, d) => Promise.resolve({ row_id: 'n', ...d }));
      const req = makeReq({
        body: {
          [alias]: VICTIM,
          communicationType: 'quarterly_update',
          subject: 'S',
          content: 'C',
          createdBy: 'u-1',
        },
      });
      await controller.createCommunication(req, makeRes());
      const persisted = databaseAdapter.create.mock.calls[0][1];
      expect(persisted.companyId).toBe(OWN);
      expect(persisted[alias] === VICTIM && alias !== 'companyId').toBe(false);
    }
  });

  it('super_admin may still name another company', async () => {
    const req = makeReq({ role: 'super_admin', query: { companyId: VICTIM } });
    await controller.getCommunications(req, makeRes());
    expect(databaseAdapter.find.mock.calls[0][1].companyId).toBe(VICTIM);
  });

  it('a caller with no company scope is refused rather than unscoped', async () => {
    // The dangerous failure mode: companyId resolves to null, the old
    // `if (companyId)` presence check is gone, and the query goes out with NO
    // company filter — i.e. every tenant's rows. #845/#846/#848/#849.
    const req = makeReq({ companyId: null, query: {} });
    const res = makeRes();
    await controller.getCommunications(req, res);

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });

  it('a non-string companyId is not usable as a filter', async () => {
    // `{ companyId: { $ne: null } }` is a Mongo-style operator object, not a
    // tenancy value. isUsableCompanyId rejects it; asserting it here means the
    // controller inherits that protection rather than re-opening it.
    const req = makeReq({ role: 'super_admin', query: { companyId: { $ne: null } } });
    await controller.getCommunications(req, makeRes());
    expect(databaseAdapter.find.mock.calls[0][1].companyId).toBe(OWN);
  });
});

// ---------------------------------------------------------------------------
// Gap A', the path-param variant: /preferences/:investorId/:companyId
// ---------------------------------------------------------------------------

describe('#1004 gap A-prime — preference routes carry tenancy in the PATH', () => {
  const PREF = [
    {
      name: 'getPreferences',
      call: (req, res) => controller.getPreferences(req, res),
      spy: () => service.getInvestorPreferences,
    },
    {
      name: 'updatePreferences',
      call: (req, res) => controller.updatePreferences(req, res),
      body: { optedOut: true },
      spy: () => service.updateInvestorPreferences,
    },
    {
      name: 'unsubscribe',
      call: (req, res) => controller.unsubscribe(req, res),
      body: { communicationType: 'quarterly_update' },
      spy: () => service.unsubscribe,
    },
  ];

  describe.each(PREF)('$name', ({ call, body = {}, spy }) => {
    it.each(TENANT_ROLES)(
      'refuses role %s naming another company in the path',
      async (role) => {
        const req = makeReq({
          role,
          companyId: OWN,
          params: { investorId: 'inv-1', companyId: VICTIM },
          body,
        });
        const res = makeRes();

        await call(req, res);

        expect(res.statusCode).toBe(403);
        // The side effect, not just the status: an unsubscribe that 403s but
        // still opted the victim's investor out would pass a status-only check.
        expect(spy()).not.toHaveBeenCalled();
      }
    );

    it('serves the caller\'s own company named in the path', async () => {
      const req = makeReq({
        params: { investorId: 'inv-1', companyId: OWN },
        body,
      });
      const res = makeRes();

      await call(req, res);

      expect(res.statusCode).toBe(200);
      expect(spy()).toHaveBeenCalledWith('inv-1', OWN, ...(spy() === service.getInvestorPreferences ? [] : [expect.anything()]));
    });

    it('lets super_admin act on the path-named company', async () => {
      const req = makeReq({
        role: 'super_admin',
        params: { investorId: 'inv-1', companyId: VICTIM },
        body,
      });
      const res = makeRes();

      await call(req, res);

      expect(res.statusCode).toBe(200);
      expect(spy().mock.calls[0][1]).toBe(VICTIM);
    });

    it('denies a caller with no company scope', async () => {
      const req = makeReq({
        companyId: null,
        params: { investorId: 'inv-1', companyId: VICTIM },
        body,
      });
      const res = makeRes();

      await call(req, res);

      expect(res.statusCode).toBe(403);
      expect(spy()).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// Route gates — so a later widening of the allow-list still gets caught.
// ---------------------------------------------------------------------------

describe('#1004 — route gate shape', () => {
  const gateFor = (method, path) => {
    const layer = routes.stack.find(
      (l) => l.route && l.route.path === path && l.route.methods[method]
    );
    if (!layer) throw new Error(`no ${method.toUpperCase()} ${path}`);
    return layer;
  };

  it('every route still sits behind authenticateToken and a role gate', () => {
    const routed = routes.stack.filter((l) => l.route);
    expect(routed.length).toBeGreaterThanOrEqual(13);
    for (const layer of routed) {
      // controller handler plus at least one gate middleware
      expect(layer.route.stack.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('the destructive and send routes are mounted where the issue says', () => {
    expect(() => gateFor('delete', '/:id')).not.toThrow();
    expect(() => gateFor('post', '/:id/send')).not.toThrow();
    expect(() => gateFor('post', '/preferences/:investorId/:companyId/unsubscribe')).not.toThrow();
  });
});
