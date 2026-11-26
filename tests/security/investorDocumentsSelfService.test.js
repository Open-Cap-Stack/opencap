/**
 * Issue #1393: no endpoint exists for "documents shared with an investor
 * stakeholder" — distinct from SPV LP documents.
 *
 * #896 ruled out both existing candidates, and I re-confirmed each:
 *
 *   GET /documents      — company-scoped via resolveTargetCompanyId, so an
 *                         investor with no companyId gets nothing.
 *   GET /me/documents   — SELF_SERVICE_ROLES is
 *                         ['super_admin','admin','founder','manager','employee','accountant'].
 *                         `investor` is absent, so it 403s.
 *
 * THE LINKAGE THE ISSUE ASSUMES DOES NOT EXIST, AND ONE THAT DOES WAS USED
 *
 * #1393 suggests resolving documents "via an Investor/Stakeholder record keyed
 * by the caller's email/userId". The obvious reading — join Document rows on a
 * `stakeholderId` — would have shipped an endpoint guaranteed to return empty:
 * `stakeholderId` is not in models/Document.js's schema, and grepping every
 * write path in controllers/ and services/ finds NOTHING that sets it on a
 * document row. (employeeSelfServiceController's getMyDocuments already joins
 * on it, which is presumably why it looks real.) Building on it would have
 * reproduced exactly the class of bug #896 was about: a filter that cannot
 * match, returning a confident empty answer.
 *
 * What DOES exist and is already server-enforced:
 *   - `Stakeholder` rows carry companyId (required), email (required) and an
 *     optional userId — so an investor stakeholder IS resolvably tied to a
 *     company without being a member of it. This is the same shape
 *     `requireLPMembership` uses via SPVInvestor for the SPV case.
 *   - `Document.sharedWith` is an array of userIds that `getDocuments` and
 *     `checkDocumentAccess` both already honour.
 *
 * So access is derived from a real stakeholder relationship, and narrowed to a
 * category allowlist, mirroring LP_READABLE_CATEGORIES.
 *
 * WHY THIS IS A DELIBERATE, BOUNDED EXCEPTION
 *
 * #1087 made company equality a hard PRECONDITION in checkDocumentAccess —
 * tenancy first, per-document rules only inside it. That is correct and is not
 * weakened here. This endpoint does not relax that check; it derives the
 * caller's entitlement from a stakeholder row that itself names the company,
 * then reads only within that company. The investor never names a company and
 * never reaches a document outside one they hold a stake in.
 */

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const controller = require('../../controllers/investorDocumentsController');

const SPONSOR = 'ainative-studio';
const RIVAL = 'spacetime-industries';

const INVESTOR = {
  userId: 'u_inv_1',
  id: 'u_inv_1',
  _id: 'u_inv_1',
  role: 'investor',
  email: 'lp@fundco.example',
  // No companyId — the #851 self-registered shape this endpoint exists for.
};

/** The investor holds a direct stake in SPONSOR, and none in RIVAL. */
const STAKEHOLDERS = [
  { _id: 'stk1', stakeholderId: 'STK-1', companyId: SPONSOR, email: 'lp@fundco.example', name: 'Fund Co', role: 'investor' },
];

const DOCS_SPONSOR = [
  { _id: 'd1', name: 'Term Sheet.pdf', category: 'Deal documents', companyId: SPONSOR, status: 'active' },
  { _id: 'd2', name: 'Cap Table Snapshot.pdf', category: 'Data room', companyId: SPONSOR, status: 'active' },
  { _id: 'd3', name: 'Disclosures.pdf', category: 'LP documents', companyId: SPONSOR, status: 'active' },
  // NOT LP material: internal governance, must never be served.
  { _id: 'd4', name: 'Founder Vesting Agreement.pdf', category: 'Equity', companyId: SPONSOR, status: 'active' },
  { _id: 'd5', name: 'Board Consent.pdf', category: 'Board Consent', companyId: SPONSOR, status: 'active' },
  { _id: 'd6', name: 'Bylaws.pdf', category: 'Bylaws', companyId: SPONSOR, status: 'active' },
  // Soft-deleted rows must not resurface.
  { _id: 'd7', name: 'Old Term Sheet.pdf', category: 'Deal documents', companyId: SPONSOR, status: 'deleted' },
];

function mockReqRes(user = INVESTOR, query = {}) {
  return {
    req: { params: {}, body: {}, query, user },
    res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
  };
}

const bodyOf = (res) => res.json.mock.calls[0][0];
const namesOf = (res) => (bodyOf(res).documents || []).map((d) => d.name).sort();

beforeEach(() => {
  jest.clearAllMocks();
  databaseAdapter.find.mockImplementation(async (model, filter) => {
    if (model === 'Stakeholder') {
      return STAKEHOLDERS.filter(
        (s) => String(s.email).toLowerCase() === String(filter?.email ?? '').toLowerCase()
      );
    }
    if (model === 'Document') {
      // Deliberately NOT emulating a company filter — any scoping has to be
      // the controller's own doing or these tests cannot detect it.
      return DOCS_SPONSOR.map((d) => ({ ...d }));
    }
    return [];
  });
});

describe('#1393 an investor stakeholder can read their own LP-appropriate documents', () => {
  it('returns the LP-readable categories', async () => {
    const { req, res } = mockReqRes();
    await controller.getMyInvestorDocuments(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(namesOf(res)).toEqual(['Cap Table Snapshot.pdf', 'Disclosures.pdf', 'Term Sheet.pdf']);
  });

  it('withholds internal governance documents', async () => {
    // This is the #896 failure it must not repeat: founder vesting agreements,
    // board consents and bylaws rendered as "documents shared with you".
    const { req, res } = mockReqRes();
    await controller.getMyInvestorDocuments(req, res);

    const names = namesOf(res);
    expect(names).not.toContain('Founder Vesting Agreement.pdf');
    expect(names).not.toContain('Board Consent.pdf');
    expect(names).not.toContain('Bylaws.pdf');
  });

  it('excludes soft-deleted documents', async () => {
    const { req, res } = mockReqRes();
    await controller.getMyInvestorDocuments(req, res);

    expect(namesOf(res)).not.toContain('Old Term Sheet.pdf');
  });

  it('never ships file bytes in a list response', async () => {
    // #902's lesson: a data-room listing must not return every document's
    // contents on one request.
    databaseAdapter.find.mockImplementation(async (model) => {
      if (model === 'Stakeholder') return STAKEHOLDERS;
      if (model === 'Document') {
        return [{ _id: 'd1', name: 'Term Sheet.pdf', category: 'Deal documents', companyId: SPONSOR, status: 'active', fileContentBase64: 'QUJD' }];
      }
      return [];
    });

    const { req, res } = mockReqRes();
    await controller.getMyInvestorDocuments(req, res);

    const payload = JSON.stringify(bodyOf(res));
    expect(payload).not.toContain('QUJD');
    expect(bodyOf(res).documents[0].hasFile).toBe(true);
  });

  it('finds documents written under EITHER tenancy spelling', async () => {
    // #1393: createDocument writes `companyId`; the upload path writes
    // `ownerCompany`; models/Document.js declares only the latter, and
    // getDocuments filters on only the former. ZeroDB cannot express OR, so
    // querying one key would silently omit every document written through the
    // other path — which on a "documents shared with you" screen reads as the
    // document not existing. Found by tests/security/undeclaredFilterKeyGuard
    // (#1242) flagging `companyId` as absent from the Document schema.
    databaseAdapter.find.mockImplementation(async (model, filter) => {
      if (model === 'Stakeholder') return STAKEHOLDERS;
      if (filter?.companyId === SPONSOR) {
        return [{ _id: 'byCompanyId', name: 'Created.pdf', category: 'Deal documents', companyId: SPONSOR, status: 'active' }];
      }
      if (filter?.ownerCompany === SPONSOR) {
        return [{ _id: 'byOwnerCompany', name: 'Uploaded.pdf', category: 'Deal documents', ownerCompany: SPONSOR, status: 'active' }];
      }
      return [];
    });

    const { req, res } = mockReqRes();
    await controller.getMyInvestorDocuments(req, res);

    expect(namesOf(res)).toEqual(['Created.pdf', 'Uploaded.pdf']);
  });

  it('does not double-count a document matching both spellings', async () => {
    databaseAdapter.find.mockImplementation(async (model) => {
      if (model === 'Stakeholder') return STAKEHOLDERS;
      // One row carrying both keys is returned by both queries.
      return [{ _id: 'both', name: 'Both.pdf', category: 'Deal documents', companyId: SPONSOR, ownerCompany: SPONSOR, status: 'active' }];
    });

    const { req, res } = mockReqRes();
    await controller.getMyInvestorDocuments(req, res);

    expect(bodyOf(res).documents).toHaveLength(1);
  });

  it('reports which company each document came from', async () => {
    // An investor may hold stakes in several companies; a flat list with no
    // attribution is unreadable.
    const { req, res } = mockReqRes();
    await controller.getMyInvestorDocuments(req, res);

    bodyOf(res).documents.forEach((d) => expect(d.companyId).toBe(SPONSOR));
  });
});

describe('#1393 the endpoint must not become a cross-tenant document reader', () => {
  it('returns nothing for an investor with no stakeholder record', async () => {
    databaseAdapter.find.mockImplementation(async (model) => (model === 'Stakeholder' ? [] : DOCS_SPONSOR));

    const { req, res } = mockReqRes();
    await controller.getMyInvestorDocuments(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(bodyOf(res).documents).toEqual([]);
  });

  it('never reads documents when no stakeholder relationship resolved', async () => {
    databaseAdapter.find.mockImplementation(async (model) => (model === 'Stakeholder' ? [] : DOCS_SPONSOR));

    const { req, res } = mockReqRes();
    await controller.getMyInvestorDocuments(req, res);

    const models = databaseAdapter.find.mock.calls.map((c) => c[0]);
    expect(models).not.toContain('Document');
  });

  it('does not honour a client-supplied companyId', async () => {
    // The caller must never be able to name the company. Their entitlement
    // comes from their own stakeholder rows, nothing else.
    const { req, res } = mockReqRes(INVESTOR, { companyId: RIVAL });
    await controller.getMyInvestorDocuments(req, res);

    const docCalls = databaseAdapter.find.mock.calls.filter((c) => c[0] === 'Document');
    docCalls.forEach(([, filter]) => expect(filter.companyId).not.toBe(RIVAL));
  });

  it('drops a document row belonging to a company the investor has no stake in', async () => {
    // ZeroDB substring-matches string fields on reads (#979), so the companyId
    // filter is not a guarantee — an exact check is required.
    databaseAdapter.find.mockImplementation(async (model) => {
      if (model === 'Stakeholder') return STAKEHOLDERS;
      return [
        { _id: 'mine', name: 'Mine.pdf', category: 'Deal documents', companyId: SPONSOR, status: 'active' },
        { _id: 'theirs', name: 'Theirs.pdf', category: 'Deal documents', companyId: RIVAL, status: 'active' },
        // The sibling-tenant prefix case: both are real tenants here.
        { _id: 'sib', name: 'Sibling.pdf', category: 'Deal documents', companyId: `${SPONSOR}-team`, status: 'active' },
      ];
    });

    const { req, res } = mockReqRes();
    await controller.getMyInvestorDocuments(req, res);

    expect(namesOf(res)).toEqual(['Mine.pdf']);
  });

  it('drops a stakeholder row whose email only substring-matches', async () => {
    // 'lp@fundco.example' must not be satisfied by 'xlp@fundco.example'.
    databaseAdapter.find.mockImplementation(async (model) => {
      if (model === 'Stakeholder') {
        return [{ _id: 'other', stakeholderId: 'STK-X', companyId: RIVAL, email: 'xlp@fundco.example', role: 'investor' }];
      }
      return DOCS_SPONSOR;
    });

    const { req, res } = mockReqRes();
    await controller.getMyInvestorDocuments(req, res);

    expect(bodyOf(res).documents).toEqual([]);
  });

  it('drops a stakeholder row carrying no resolvable company (#970)', async () => {
    databaseAdapter.find.mockImplementation(async (model) => {
      if (model === 'Stakeholder') {
        return [{ _id: 'nc', stakeholderId: 'STK-NC', email: 'lp@fundco.example', role: 'investor' }];
      }
      return DOCS_SPONSOR;
    });

    const { req, res } = mockReqRes();
    await controller.getMyInvestorDocuments(req, res);

    expect(bodyOf(res).documents).toEqual([]);
  });

  it('refuses a caller with no email and no userId to resolve', async () => {
    const { req, res } = mockReqRes({ role: 'investor' });
    await controller.getMyInvestorDocuments(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('#1393 multi-company investors', () => {
  it('aggregates across every company the investor holds a stake in', async () => {
    databaseAdapter.find.mockImplementation(async (model, filter) => {
      if (model === 'Stakeholder') {
        return [
          { _id: 's1', stakeholderId: 'STK-1', companyId: SPONSOR, email: 'lp@fundco.example', role: 'investor' },
          { _id: 's2', stakeholderId: 'STK-2', companyId: RIVAL, email: 'lp@fundco.example', role: 'investor' },
        ];
      }
      const all = [
        { _id: 'a', name: 'Sponsor Term Sheet.pdf', category: 'Deal documents', companyId: SPONSOR, status: 'active' },
        { _id: 'b', name: 'Rival Term Sheet.pdf', category: 'Deal documents', companyId: RIVAL, status: 'active' },
      ];
      return filter?.companyId ? all.filter((d) => d.companyId === filter.companyId) : all;
    });

    const { req, res } = mockReqRes();
    await controller.getMyInvestorDocuments(req, res);

    expect(namesOf(res)).toEqual(['Rival Term Sheet.pdf', 'Sponsor Term Sheet.pdf']);
  });

  it('deduplicates a document reachable through two stakeholder rows', async () => {
    databaseAdapter.find.mockImplementation(async (model) => {
      if (model === 'Stakeholder') {
        return [
          { _id: 's1', stakeholderId: 'STK-1', companyId: SPONSOR, email: 'lp@fundco.example', role: 'investor' },
          { _id: 's2', stakeholderId: 'STK-2', companyId: SPONSOR, email: 'lp@fundco.example', role: 'investor' },
        ];
      }
      return [{ _id: 'dup', name: 'Term Sheet.pdf', category: 'Deal documents', companyId: SPONSOR, status: 'active' }];
    });

    const { req, res } = mockReqRes();
    await controller.getMyInvestorDocuments(req, res);

    expect(bodyOf(res).documents).toHaveLength(1);
  });
});

describe('#1393 the route must be gated to the investor self-service shape', () => {
  const routesSource = require('fs').readFileSync(
    require('path').join(__dirname, '../../routes/v1/investorDocumentsRoutes.js'),
    'utf8'
  );

  it('requires authentication', () => {
    expect(routesSource).toMatch(/authenticateToken/);
  });

  it('allows the investor role', () => {
    expect(routesSource).toMatch(/'investor'/);
  });

  it('is a /me-shaped route, so no caller can name another subject', () => {
    // A `/investors/:id/documents` route would need an ownership check on the
    // path param; a /me route cannot be pointed at anyone else by construction.
    expect(routesSource).toMatch(/router\.get\('\/documents'/);
  });

  it('is mounted by the app', () => {
    const appSource = require('fs').readFileSync(
      require('path').join(__dirname, '../../app.js'),
      'utf8'
    );
    // routes/v1/aiDocumentRoutes.js is an unmounted file (#1316) — a route
    // nobody mounted is a feature that silently does not exist.
    expect(appSource).toMatch(/investorDocumentsRoutes/);
  });
});
