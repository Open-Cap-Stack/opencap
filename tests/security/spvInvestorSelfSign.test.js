/**
 * Issue #886: no path exists anywhere for an `investor`-role user to sign
 * anything themselves.
 *
 * Confirmed against main before building:
 *   - routes/v1/safeRoutes.js's /sign/investor and /sign/company are both
 *     gated hasRole(['super_admin','admin','founder','manager']). So "investor
 *     signing" there is an ADMIN recording that an investor signed elsewhere,
 *     not the investor acting. The issue is right that it is not a model to
 *     extend.
 *   - routes/v1/digitalSignatureRoutes.js: EVERY route, /sign included, is
 *     gated to the same staff list. `investor` appears nowhere in the file.
 *   - controllers/SPVDocument.js tracks per-document `signatories` and has an
 *     admin `sendSignatureReminder`, but nothing lets the signatory act on the
 *     reminder.
 *
 * THE LEGAL DECISION THE ISSUE ASKS FOR IS ALREADY MADE IN-REPO
 *
 * #886 says the e-signature compliance bar (typed-name-and-IP vs a real
 * vendor) is "a legal-exposure decision, not a technical one" and recommends
 * product/legal weigh in before backend work. That is the right instinct, and
 * it is also already settled for this codebase:
 * services/digitalSignatureService.recordSignature records
 * `{ ...signatureData, ipAddress, userAgent, timestamp }` plus an `auditTrail`
 * entry carrying the same. So the bar is captured-signature + IP + user agent
 * + timestamp + audit trail.
 *
 * This endpoint matches that contract exactly rather than inventing a second
 * one. It does NOT make the vendor decision — no DocuSign/HelloSign
 * integration is added, and the shape is deliberately the one an external
 * provider would later populate, so adopting a vendor is a change of WHO
 * captures the signature, not of what is stored.
 *
 * WHAT THIS FILE IS MOSTLY ABOUT: SELF-SCOPING
 *
 * The one genuinely dangerous property is that an LP must be able to sign
 * their OWN signatory entry and no one else's. #886 names the precedent
 * (`PATCH /spv/:id/investors/me`), and that is the property most of these
 * cases assert.
 */

jest.mock('../../services/emailService', () => ({
  sendSPVInvite: jest.fn().mockResolvedValue(undefined),
  sendSPVCommitmentConfirmed: jest.fn().mockResolvedValue(undefined),
  sendSPVWireInstructions: jest.fn().mockResolvedValue(undefined),
  sendSPVWireReceived: jest.fn().mockResolvedValue(undefined),
  sendSPVStatusChange: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../models/SPV', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  findBySPVID: jest.fn(),
  normalizeStatus: jest.fn((s) => s),
}));

jest.mock('../../models/SPVDocument', () => ({
  findOne: jest.fn(),
  findBySPV: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
}));

jest.mock('../../models/SPVTimeline', () => ({
  create: jest.fn().mockResolvedValue({}),
  findBySPV: jest.fn().mockResolvedValue([]),
}));

const SPV = require('../../models/SPV');
const SPVDocument = require('../../models/SPVDocument');
const SPVTimeline = require('../../models/SPVTimeline');
const controller = require('../../controllers/SPVDocument');

const SPV_ID = 'spv_9a097271-4df9-4cf1-8efa-889fa7411a60';
const DOC_ID = 'doc_1';
const SPONSOR_COMPANY = 'comp_sponsor';

const SPV_ROW = { SPVID: SPV_ID, Name: 'Growth Fund I', ParentCompanyID: SPONSOR_COMPANY, Status: 'raising' };

/** The caller: a proved LP, no company of their own (#851). */
const LP = {
  userId: 'u_lp_1', id: 'u_lp_1', _id: 'u_lp_1',
  role: 'investor', email: 'lp@fundco.example', name: 'Fund Co',
};

/** Another LP on the same document — the one that must stay untouched. */
const OTHER_SIGNATORY = { id: 'sig_other', name: 'Other LP', email: 'other@lp.example', status: 'pending' };
const OWN_SIGNATORY = { id: 'sig_mine', name: 'Fund Co', email: 'lp@fundco.example', status: 'pending' };

function docRow(overrides = {}) {
  return {
    _id: DOC_ID,
    row_id: DOC_ID,
    spvId: SPV_ID,
    companyId: SPONSOR_COMPANY,
    name: 'Subscription Agreement.pdf',
    category: 'LP documents',
    signatories: [{ ...OWN_SIGNATORY }, { ...OTHER_SIGNATORY }],
    ...overrides,
  };
}

function mockReqRes(user = LP, body = {}, params = { id: SPV_ID, docId: DOC_ID }) {
  const req = {
    params,
    body,
    query: {},
    user,
    ip: '203.0.113.7',
    headers: { 'user-agent': 'Mozilla/5.0 (test)' },
    get: (h) => (String(h).toLowerCase() === 'user-agent' ? 'Mozilla/5.0 (test)' : undefined),
  };
  if (user.role === 'investor') {
    req.lpRecord = { spvId: SPV_ID, userId: user.userId, email: user.email, status: 'committed' };
  }
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  return { req, res };
}

const writtenSignatories = () => {
  const call = SPVDocument.findOneAndUpdate.mock.calls[0]
    || SPVDocument.updateOne.mock.calls[0];
  if (!call) return null;
  const update = call[1] || {};
  return update.$set?.signatories ?? update.signatories ?? null;
};

beforeEach(() => {
  jest.clearAllMocks();
  SPV.findBySPVID.mockResolvedValue({ ...SPV_ROW });
  SPV.findOne.mockResolvedValue({ ...SPV_ROW });
  SPV.findById.mockResolvedValue(null);
  SPVDocument.findOne.mockResolvedValue(docRow());
  SPVDocument.findOneAndUpdate.mockImplementation(async (_f, u) => ({ ...docRow(), ...(u.$set || u) }));
  SPVDocument.updateOne.mockResolvedValue({ modifiedCount: 1 });
});

describe('#886 a proved LP can sign their own signatory entry', () => {
  it('records the signature', async () => {
    const { req, res } = mockReqRes(LP, { signatureData: { typedName: 'Fund Co', method: 'typed' } });
    await controller.signDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const sigs = writtenSignatories();
    const mine = sigs.find((s) => s.id === 'sig_mine');
    expect(mine.status).toBe('signed');
    expect(mine.signedAt).toBeTruthy();
  });

  it('captures IP, user agent and timestamp — the bar digitalSignatureService already sets', async () => {
    // #886 asks for a decision on what "signature" means. Not invented here:
    // digitalSignatureService.recordSignature already stores
    // { ...signatureData, ipAddress, userAgent, timestamp }. Matching it keeps
    // one contract, and leaves room for a vendor to populate the same shape.
    const { req, res } = mockReqRes(LP, { signatureData: { typedName: 'Fund Co', method: 'typed' } });
    await controller.signDocument(req, res);

    const mine = writtenSignatories().find((s) => s.id === 'sig_mine');
    expect(mine.signatureData.ipAddress).toBe('203.0.113.7');
    expect(mine.signatureData.userAgent).toBe('Mozilla/5.0 (test)');
    expect(mine.signatureData.timestamp).toBeTruthy();
    expect(mine.signatureData.typedName).toBe('Fund Co');
  });

  it('writes a timeline entry for the signature', async () => {
    const { req, res } = mockReqRes(LP, { signatureData: { typedName: 'Fund Co' } });
    await controller.signDocument(req, res);

    expect(SPVTimeline.create).toHaveBeenCalled();
    const entry = SPVTimeline.create.mock.calls[0][0];
    expect(entry.spvId).toBe(SPV_ID);
    // Attributed to the SPV's company, not the signer's (an LP has none).
    expect(entry.companyId).toBe(SPONSOR_COMPANY);
  });

  it('requires signatureData — an empty signature is not a signature', async () => {
    const { req, res } = mockReqRes(LP, {});
    await controller.signDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(SPVDocument.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses a second signature from the same signatory', async () => {
    SPVDocument.findOne.mockResolvedValue(docRow({
      signatories: [{ ...OWN_SIGNATORY, status: 'signed', signedAt: '2026-01-01T00:00:00.000Z' }],
    }));

    const { req, res } = mockReqRes(LP, { signatureData: { typedName: 'Fund Co' } });
    await controller.signDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(SPVDocument.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('#886 THE self-scoping property — an LP must not sign for anyone else', () => {
  // The precedent #886 names is PATCH /spv/:id/investors/me. The caller never
  // names the signatory; it is resolved from their own identity.
  it('leaves the other signatory untouched', async () => {
    const { req, res } = mockReqRes(LP, { signatureData: { typedName: 'Fund Co' } });
    await controller.signDocument(req, res);

    const other = writtenSignatories().find((s) => s.id === 'sig_other');
    expect(other.status).toBe('pending');
    expect(other.signedAt).toBeUndefined();
    expect(other.signatureData).toBeUndefined();
  });

  it('ignores a client-supplied signatoryId naming another LP', async () => {
    // The whole attack. If the endpoint honoured this, one LP could forge
    // another LP's execution of a subscription agreement — a forged corporate
    // consent, not a data leak.
    const { req, res } = mockReqRes(LP, {
      signatoryId: 'sig_other',
      signatureData: { typedName: 'Other LP' },
    });
    await controller.signDocument(req, res);

    const sigs = writtenSignatories();
    expect(sigs.find((s) => s.id === 'sig_other').status).toBe('pending');
    expect(sigs.find((s) => s.id === 'sig_mine').status).toBe('signed');
  });

  it('404s an LP who is not a signatory on this document', async () => {
    SPVDocument.findOne.mockResolvedValue(docRow({ signatories: [{ ...OTHER_SIGNATORY }] }));

    const { req, res } = mockReqRes(LP, { signatureData: { typedName: 'Fund Co' } });
    await controller.signDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(SPVDocument.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('matches the signatory on email case-insensitively, but not by substring', async () => {
    // 'lp@fundco.example' must not be satisfied by 'xlp@fundco.example'.
    SPVDocument.findOne.mockResolvedValue(docRow({
      signatories: [{ id: 'sig_near', name: 'Near Miss', email: 'xlp@fundco.example', status: 'pending' }],
    }));

    const { req, res } = mockReqRes(LP, { signatureData: { typedName: 'Fund Co' } });
    await controller.signDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('accepts a signatory matched by userId when the email differs', async () => {
    SPVDocument.findOne.mockResolvedValue(docRow({
      signatories: [{ id: 'sig_byuser', name: 'Fund Co', userId: 'u_lp_1', status: 'pending' }],
    }));

    const { req, res } = mockReqRes(LP, { signatureData: { typedName: 'Fund Co' } });
    await controller.signDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(writtenSignatories().find((s) => s.id === 'sig_byuser').status).toBe('signed');
  });
});

describe('#886 tenancy and document scoping', () => {
  it('404s a document belonging to a different SPV', async () => {
    SPVDocument.findOne.mockResolvedValue(null);

    const { req, res } = mockReqRes(LP, { signatureData: { typedName: 'Fund Co' } });
    await controller.signDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('pins the lookup to BOTH the docId and the spvId', async () => {
    // A docId belonging to another SPV must not be servable through this SPV's
    // route — the same pinning downloadDocument already does.
    const { req, res } = mockReqRes(LP, { signatureData: { typedName: 'Fund Co' } });
    await controller.signDocument(req, res);

    const [filter] = SPVDocument.findOne.mock.calls[0];
    expect(filter.spvId).toBe(SPV_ID);
    expect(filter._id).toBe(DOC_ID);
  });

  it('404s when the SPV itself does not exist', async () => {
    SPV.findBySPVID.mockResolvedValue(null);
    SPV.findOne.mockResolvedValue(null);
    SPV.findById.mockResolvedValue(null);

    const { req, res } = mockReqRes(LP, { signatureData: { typedName: 'Fund Co' } });
    await controller.signDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('403s staff from an unrelated company', async () => {
    const { req, res } = mockReqRes(
      { userId: 'u_x', id: 'u_x', role: 'founder', email: 'f@other.example', companyId: 'comp_unrelated' },
      { signatureData: { typedName: 'Someone' } }
    );
    await controller.signDocument(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(SPVDocument.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses an investor-role caller with no lpRecord', async () => {
    // requireLPMembership did not run, or did not pass. The handler must not
    // treat the role alone as proof of membership.
    const { req, res } = mockReqRes(LP, { signatureData: { typedName: 'Fund Co' } });
    delete req.lpRecord;
    await controller.signDocument(req, res);

    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(SPVDocument.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('#886 route wiring', () => {
  const routesSource = require('fs').readFileSync(
    require('path').join(__dirname, '../../routes/v1/spvRoutes.js'),
    'utf8'
  );

  it('the sign route exists and admits the investor role', () => {
    const m = routesSource.match(
      /router\.post\('\/:id\/documents\/:docId\/sign'[\s\S]{0,400}?\)/
    );
    expect(m).toBeTruthy();
    expect(m[0]).toContain("'investor'");
  });

  it('the sign route is gated by requireLPMembership', () => {
    // The handler's self-scoping relies on req.lpRecord being set upstream.
    expect(routesSource).toMatch(
      /router\.post\('\/:id\/documents\/:docId\/sign'[\s\S]{0,400}?requireLPMembership/
    );
  });
});
