'use strict';

/**
 * Issue #1725 — `/investors/me/documents` hands every document a `downloadUrl`
 * that 403s for the role the endpoint exists to serve.
 *
 * ## The dead link
 *
 * #1393 (PR #1417) added the list endpoint and its projection:
 *
 *     downloadUrl: fileContentBase64 && docId
 *       ? `/api/v1/documents/${docId}/download`
 *       : null
 *
 * That target is `routes/v1/documentRoutes.js:118`, gated
 * `hasRole(['super_admin','admin','founder','manager','service_provider'])`.
 * `investor` is absent. So the listing is correct, the entitlement behind it is
 * correct, and the only action it offers is closed to its own audience.
 *
 * ## Why no existing test caught it
 *
 * The two sides are each tested, correctly, in isolation. The controller's
 * tests assert the projection's SHAPE — `downloadUrl` present when there are
 * bytes, null otherwise. A string is a string; nothing resolves it. The route
 * tests assert the gate rejects non-allowlisted roles, which is the behaviour
 * the gate is supposed to have. Neither is wrong; the defect is only visible by
 * crossing them.
 *
 * Same family as #1694 (two correct layers, the defect in the gap) and #1702
 * (a guard verified at the layer that has it, a second path reaching the same
 * surface untested). The rule these keep teaching: a URL emitted by one module
 * and authorised by another needs a test that FOLLOWS THE LINK.
 *
 * So the first describe below does exactly that — it reads the `downloadUrl`
 * out of a real list response and dispatches it against the real router stack,
 * rather than asserting anything about the string.
 *
 * ## What the fix is not
 *
 * Not `investor` added to `/documents/:id/download`: that route resolves scope
 * through the general company path and would not honour the stakeholder
 * entitlement computed here, while widening a company-scoped surface to a role
 * that may have no company at all (#851). And not bytes inlined into the list
 * response — #902, which `projectInvestorDocument`'s own docstring already
 * refuses.
 *
 * The sibling route mirrors the SPV side, which got this right:
 * `GET /spv/:id/documents/:docId/download` exists beside its list and carries
 * `requireLPMembership` (routes/v1/spvRoutes.js:322).
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-1725';

const express = require('express');
const request = require('supertest');

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));

// Authentication is not what this issue is about; the route's own
// `authenticateToken` is replaced by an injector so each case can state
// exactly who is calling.
jest.mock('../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    req.user = req.__testUser;
    return next();
  },
}));

const databaseAdapter = require('../../services/databaseAdapter');

const COMPANY = 'COMP-1725';
const OTHER_COMPANY = 'COMP-1725-OTHER';
const INVESTOR_EMAIL = 'lp@fundco.example';
const DOC_ID = 'doc-1725-readable';

const INVESTOR = {
  userId: 'u-inv-1725',
  _id: 'u-inv-1725',
  email: INVESTOR_EMAIL,
  role: 'investor',
  // The #851 case: an investor may legitimately carry no companyId at all.
  companyId: null,
};

const stakeholderRow = (over = {}) => ({
  row_id: 'sh-1725',
  email: INVESTOR_EMAIL,
  userId: INVESTOR.userId,
  companyId: COMPANY,
  type: 'investor',
  ...over,
});

const documentRow = (over = {}) => ({
  row_id: DOC_ID,
  name: 'Series A Term Sheet.pdf',
  fileName: 'Series A Term Sheet.pdf',
  category: 'Deal documents',
  companyId: COMPANY,
  contentType: 'application/pdf',
  fileContentBase64: Buffer.from('%PDF-1.4 1725 bytes').toString('base64'),
  ...over,
});

/**
 * The real app surface: both routers mounted where app.js mounts them, so a
 * `downloadUrl` can be dispatched verbatim rather than re-parsed.
 */
const makeApp = (user) => {
  const app = express();
  app.use((req, res, next) => { req.__testUser = user; next(); });
  app.use('/api/v1/investors/me', require('../../routes/v1/investorDocumentsRoutes'));
  app.use('/api/v1/documents', require('../../routes/v1/documentRoutes'));
  return app;
};

/** Stakeholder lookups resolve the investor; Document lookups return rows. */
const wireAdapter = ({ stakeholders = [stakeholderRow()], documents = [documentRow()] } = {}) => {
  databaseAdapter.find.mockImplementation(async (model) => {
    if (model === 'Stakeholder') return stakeholders;
    if (model === 'Document') return documents;
    return [];
  });
  databaseAdapter.findOne.mockImplementation(async (model, query) => {
    if (model !== 'Document') return null;
    const wanted = query?.row_id || query?._id || query?.id;
    return documents.find((d) => (d.row_id || d._id || d.id) === wanted) || null;
  });
};

beforeEach(() => {
  jest.clearAllMocks();
  wireAdapter();
});

describe('#1725 the link the listing hands out must actually resolve', () => {
  it('follows downloadUrl from a real list response and gets the bytes', async () => {
    // THE CORE ASSERTION, and the one no existing test makes: the URL is taken
    // from the response rather than written by hand, then dispatched against
    // the real router stack. Pre-fix it points at /api/v1/documents/:id/download
    // and comes back 403.
    const app = makeApp(INVESTOR);

    const list = await request(app).get('/api/v1/investors/me/documents');
    expect(list.status).toBe(200);
    expect(list.body.documents).toHaveLength(1);

    const { downloadUrl } = list.body.documents[0];
    expect(typeof downloadUrl).toBe('string');

    const download = await request(app).get(downloadUrl);

    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toMatch(/application\/pdf/);
  });

  it('does not hand out a link into a route that excludes investors', async () => {
    // Names the specific dead target, so a future projection change that
    // re-points at it fails here with the reason rather than just a 403.
    const list = await request(makeApp(INVESTOR)).get('/api/v1/investors/me/documents');

    expect(list.body.documents[0].downloadUrl)
      .not.toMatch(/^\/api\/v1\/documents\/[^/]+\/download$/);
  });

  it('still hands out NO link when the row carries no bytes (#902 preserved)', async () => {
    // The existing guard must survive: a link certain to fail is the dead-href
    // problem, which is this issue in its original costume.
    wireAdapter({ documents: [documentRow({ fileContentBase64: undefined })] });

    const list = await request(makeApp(INVESTOR)).get('/api/v1/investors/me/documents');

    expect(list.body.documents[0].downloadUrl).toBeNull();
    expect(list.body.documents[0].hasFile).toBe(false);
  });

  it('never ships the bytes in the list response itself (#902)', async () => {
    const list = await request(makeApp(INVESTOR)).get('/api/v1/investors/me/documents');

    expect(list.body.documents[0]).not.toHaveProperty('fileContentBase64');
    expect(list.body.documents[0]).not.toHaveProperty('content');
  });
});

describe('#1725 the download re-derives the entitlement, never trusts the listing', () => {
  it('refuses a document in a company the caller holds no stake in', async () => {
    // The listing and the download are separate requests. An investor who
    // learns an id must not be able to fetch it just because the id is valid.
    wireAdapter({
      stakeholders: [stakeholderRow({ companyId: COMPANY })],
      documents: [documentRow({ row_id: 'doc-foreign', companyId: OTHER_COMPANY })],
    });

    const res = await request(makeApp(INVESTOR))
      .get('/api/v1/investors/me/documents/doc-foreign/download');

    expect(res.status).toBe(403);
  });

  it('refuses a category outside INVESTOR_READABLE_CATEGORIES', async () => {
    // #896's capture is exactly this: bylaws and a cap-table summary under
    // "documents shared with you". Reading the BYTES is a bigger step than
    // seeing a row, so the narrowing has to hold on this path too.
    wireAdapter({ documents: [documentRow({ category: 'Board consents' })] });

    const res = await request(makeApp(INVESTOR))
      .get(`/api/v1/investors/me/documents/${DOC_ID}/download`);

    expect(res.status).toBe(403);
  });

  it('refuses a deleted row', async () => {
    wireAdapter({ documents: [documentRow({ status: 'deleted' })] });

    const res = await request(makeApp(INVESTOR))
      .get(`/api/v1/investors/me/documents/${DOC_ID}/download`);

    expect([403, 404]).toContain(res.status);
  });

  it('refuses when the caller resolves to no stakeholder rows at all', async () => {
    wireAdapter({ stakeholders: [] });

    const res = await request(makeApp(INVESTOR))
      .get(`/api/v1/investors/me/documents/${DOC_ID}/download`);

    expect([403, 404]).toContain(res.status);
  });

  it('enforces #979 exact matching — a substring stakeholder match is not an entitlement', async () => {
    // ZeroDB substring-matches string fields on reads, so a lookup for
    // 'lp@fundco.example' can return 'xlp@fundco.example' — a different person
    // at a different company. The list endpoint already re-verifies exactly;
    // the download must not be the place that forgets.
    wireAdapter({
      stakeholders: [stakeholderRow({
        row_id: 'sh-other',
        email: `x${INVESTOR_EMAIL}`,
        userId: 'u-someone-else',
        companyId: OTHER_COMPANY,
      })],
      documents: [documentRow({ companyId: OTHER_COMPANY })],
    });

    const res = await request(makeApp(INVESTOR))
      .get(`/api/v1/investors/me/documents/${DOC_ID}/download`);

    expect(res.status).toBe(403);
  });

  it('refuses a caller with neither email nor userId rather than answering empty', async () => {
    // "We could not identify you" and "you have no documents" are different
    // facts — the list endpoint already draws this line and says why.
    const res = await request(makeApp({ role: 'investor' }))
      .get(`/api/v1/investors/me/documents/${DOC_ID}/download`);

    expect(res.status).toBe(403);
  });
});

describe('#1725 the download contract matches its siblings', () => {
  it('defaults to attachment disposition with a filename', async () => {
    const res = await request(makeApp(INVESTOR))
      .get(`/api/v1/investors/me/documents/${DOC_ID}/download`);

    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="/);
  });

  it('honours ?disposition=inline and relaxes framing same-origin only', async () => {
    // Mirrors documentController and SPVDocument so the frontend's existing
    // viewer works unchanged — the reason both of those carry these headers.
    const res = await request(makeApp(INVESTOR))
      .get(`/api/v1/investors/me/documents/${DOC_ID}/download?disposition=inline`);

    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/^inline;/);
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['content-security-policy']).toMatch(/frame-ancestors 'self'/);
  });

  it('explains a row whose bytes are gone instead of bare 404ing it', async () => {
    // #235: rows uploaded before bytes moved into the row carry only a /tmp
    // path, and on Railway those bytes are already gone. "Not found" would
    // send the user hunting for a listing bug.
    wireAdapter({ documents: [documentRow({ fileContentBase64: undefined })] });

    const res = await request(makeApp(INVESTOR))
      .get(`/api/v1/investors/me/documents/${DOC_ID}/download`);

    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).toMatch(/re-?upload/i);
  });

  it('404s an unknown document id', async () => {
    const res = await request(makeApp(INVESTOR))
      .get('/api/v1/investors/me/documents/does-not-exist/download');

    expect([403, 404]).toContain(res.status);
  });
});

describe('#1725 staff preview keeps working, and stays scoped to their OWN stake', () => {
  it('lets a founder who holds a stake download it', async () => {
    // The route's existing reasoning: staff may preview what their investors
    // see. Safe because the company set comes from the CALLER's own
    // stakeholder rows.
    const founder = { ...INVESTOR, role: 'founder', email: INVESTOR_EMAIL };

    const res = await request(makeApp(founder))
      .get(`/api/v1/investors/me/documents/${DOC_ID}/download`);

    expect(res.status).toBe(200);
  });

  it('refuses an admin who administers the company but holds no stake in it', async () => {
    // The anti-widening case. An admin of COMPANY has no stakeholder row, so
    // this route gives them nothing — they have other endpoints for that, and
    // a /me route must not quietly become an admin read.
    wireAdapter({ stakeholders: [] });
    const admin = {
      userId: 'u-admin', _id: 'u-admin', email: 'admin@sponsor.example',
      role: 'admin', companyId: COMPANY,
    };

    const res = await request(makeApp(admin))
      .get(`/api/v1/investors/me/documents/${DOC_ID}/download`);

    expect([403, 404]).toContain(res.status);
  });
});
