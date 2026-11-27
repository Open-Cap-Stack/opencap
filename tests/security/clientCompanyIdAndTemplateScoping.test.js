'use strict';

/**
 * Issues #1055, #1150, #1152 — three handlers that read a company and then did
 * not use it to constrain anything.
 *
 * #1055 — PRESENCE CHECKED, NEVER COMPARED
 *
 *     const companyId = req.user?.companyId;
 *     if (!companyId) return res.status(400).json({ error: 'Company context required' });
 *     ...
 *     await zerodbService.updateRows(TABLE, { filter: { row_id: req.params.id }, update: updates });
 *     await zerodbService.deleteRowById(TABLE, req.params.id);
 *
 * `companyId` was read into a local and never referenced again. The handler
 * verified the caller HAD a company and never that the template was theirs —
 * the #961/#963/#1030 shape. It reads as scoped, which is the whole problem: a
 * reviewer sees a companyId guard and a 400 beneath it and moves on.
 *
 * Worse than the issue states: `routes/v1/emailTemplateRoutes.js` applies
 * `authenticateToken` and NO role gate at all, so this was reachable by every
 * authenticated caller down to `client`.
 *
 * `getTemplate` in the same file already did it correctly — query the caller's
 * company, then match the id within that result set. So the rule existed here
 * and the two mutating handlers just did not use it.
 *
 * #1150 — A CLIENT-SUPPLIED companyId WITH NO COMPARISON AND NO FALLBACK
 *
 *     const { companyId } = req.query;
 *     const bounced = await emailTrackingService.getBouncedEmails(companyId);
 *
 * Two failures in one line. Naming another company's id was honoured outright;
 * OMITTING it was worse, because the service builds
 * `{ companyId, status: 'bounced' }` and an undefined value serialises away
 * (#1033) — an unconstrained query across every tenant. These lists are
 * recipient email addresses, so it leaked who each company has been contacting.
 *
 * #1152 — THE SAME, PLUS A FOURTH COPY OF THE #1167 BYPASS
 *
 * `getGeneralAnalytics` trusted `req.query.companyId` and returned
 * platform-wide analytics when it was omitted. While fixing it, its access
 * filter turned out to be a FOURTH hand-rolled copy of the document access rule
 * with the same `role === 'admin'` bypass that #1087 fixed in
 * checkDocumentAccess and #1167 fixed in three sibling handlers. Missed by both
 * because this handler was filed as a separate issue about a query param, so
 * nobody reading either issue had reason to look at its filter.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/zerodbService', () => ({
  queryRows: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRowById: jest.fn(),
}));
jest.mock('../../services/emailTrackingService', () => ({
  getBouncedEmails: jest.fn(),
  getSuppressedEmails: jest.fn(),
}));
jest.mock('../../services/vectorService', () => ({
  searchSimilarDocuments: jest.fn(), findSimilarDocuments: jest.fn(),
  getDocumentAnalytics: jest.fn(), indexDocument: jest.fn(),
}));

const zerodbService = require('../../services/zerodbService');
const emailTrackingService = require('../../services/emailTrackingService');

const emailTemplateController = require('../../controllers/emailTemplateController');
const emailTrackingController = require('../../controllers/emailTrackingController');
const documentController = require('../../controllers/documentController');

const MY_CO = 'ainative-studio';
const VICTIM_CO = 'spacetime-industries';

// emailTemplateRoutes has NO role gate, so `client` really does reach it.
const CLIENT = { userId: 'u1', role: 'client', companyId: MY_CO };
const ADMIN = { userId: 'u2', role: 'admin', companyId: MY_CO };
const FOUNDER = { userId: 'u3', role: 'founder', companyId: MY_CO };
const PLATFORM = { userId: 'sa', role: 'super_admin', companyId: MY_CO };
const SCOPELESS = { userId: 'u4', role: 'admin', companyId: undefined };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, { id, body = {}, query = {} } = {}) => {
  const res = mkRes();
  await handler({ params: id === undefined ? {} : { id }, body, query, user }, res);
  return res;
};

beforeEach(() => { jest.resetAllMocks(); });

// ──────────────────────── #1055 email templates ──────────────────────────────

describe('#1055 email template update/delete must use the company, not just check it', () => {
  const MINE = {
    row_id: 'row-mine', id: 'row-mine', companyId: MY_CO,
    type: 'email_template', name: 'My Template',
  };

  // queryRows is what the handler uses to resolve. Model ZeroDB's real
  // behaviour: the companyId filter substring-matches (#979), so a victim row
  // can appear in a result set the caller should not see.
  const armRows = (rows) => {
    zerodbService.queryRows.mockImplementation((_t, { filters = {} } = {}) =>
      Promise.resolve({
        data: rows
          .filter(r => Object.entries(filters).every(([k, v]) =>
            v === undefined || String(r[k] ?? '').includes(String(v))))
          .map(r => ({ row_id: r.row_id, row_data: r })),
      })
    );
  };

  test('a client cannot update another company\'s template', async () => {
    armRows([{ ...MINE, row_id: 'row-theirs', id: 'row-theirs', companyId: VICTIM_CO }]);

    const res = await call(emailTemplateController.updateTemplate, CLIENT, {
      id: 'row-theirs', body: { name: 'hijacked' },
    });

    expect(res.statusCode).toBe(404);
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  test('a client cannot delete another company\'s template', async () => {
    armRows([{ ...MINE, row_id: 'row-theirs', id: 'row-theirs', companyId: VICTIM_CO }]);

    const res = await call(emailTemplateController.deleteTemplate, CLIENT, { id: 'row-theirs' });

    expect(res.statusCode).toBe(404);
    expect(zerodbService.deleteRowById).not.toHaveBeenCalled();
  });

  test('the caller\'s own template is still updatable, and the write targets that row', async () => {
    armRows([MINE]);
    zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });

    const res = await call(emailTemplateController.updateTemplate, CLIENT, {
      id: 'row-mine', body: { name: 'Renamed' },
    });

    expect(res.statusCode).toBe(200);
    const [, opts] = zerodbService.updateRows.mock.calls[0];

    // Issue #1623: this asserted `{ row_id, companyId }` exactly. #1643 then
    // removed the companyId term — correctly, because the two-key shape fell
    // off zerodbService's arity-gated row_id fast path and silently wrote
    // nothing — but this assertion was left behind and began failing on main.
    //
    // The company term was never the protection here. `findOwnTemplate` runs
    // first and is strictly stronger: it 404s a foreign template and compares
    // companyId for EXACT equality, because ZeroDB substring-matches string
    // fields (#979) — which the sibling test below pins directly. So what this
    // test should assert is that the write targets the row that was resolved
    // and ownership-checked, which is what it now does.
    expect(opts.filter.row_id).toBe('row-mine');
    expect(opts.update.name).toBe('Renamed');
  });

  test('the caller\'s own template is still deletable', async () => {
    armRows([MINE]);
    zerodbService.deleteRowById.mockResolvedValue({ deleted: 1 });

    const res = await call(emailTemplateController.deleteTemplate, CLIENT, { id: 'row-mine' });

    expect(res.statusCode).toBe(200);
    expect(zerodbService.deleteRowById).toHaveBeenCalledWith('notifications', 'row-mine');
  });

  test('a substring-matching company cannot reach the victim\'s template (#979)', async () => {
    // Caller's company is a prefix of the victim's, so ZeroDB's filter returns
    // the victim row. The post-filter has to reject it on exact equality.
    const PREFIX_CALLER = { userId: 'u9', role: 'client', companyId: 'ainative' };
    armRows([{ ...MINE, row_id: 'row-theirs', id: 'row-theirs', companyId: 'ainative-studio' }]);

    const res = await call(emailTemplateController.deleteTemplate, PREFIX_CALLER, {
      id: 'row-theirs',
    });

    expect(res.statusCode).toBe(404);
    expect(zerodbService.deleteRowById).not.toHaveBeenCalled();
  });
});

// ─────────────────── #1150 bounced / suppressed email lists ──────────────────

describe('#1150 bounced/suppressed lists must be pinned to the caller\'s company', () => {
  test.each([
    ['getBouncedEmails', 'getBouncedEmails'],
    ['getSuppressedEmails', 'getSuppressedEmails'],
  ])('%s ignores a client-named company and uses the caller\'s own', async (handler, svc) => {
    emailTrackingService[svc].mockResolvedValue([]);

    const res = await call(emailTrackingController[handler], FOUNDER, {
      query: { companyId: VICTIM_CO },
    });

    expect(res.statusCode).toBe(200);
    expect(emailTrackingService[svc]).toHaveBeenCalledWith(MY_CO);
  });

  test.each([
    ['getBouncedEmails', 'getBouncedEmails'],
    ['getSuppressedEmails', 'getSuppressedEmails'],
  ])('%s refuses a scopeless caller rather than querying every tenant', async (handler, svc) => {
    // The worse half: omitting companyId used to leave the service filtering on
    // `{ companyId: undefined }`, which serialises away (#1033).
    emailTrackingService[svc].mockResolvedValue([]);

    const res = await call(emailTrackingController[handler], SCOPELESS, { query: {} });

    expect(res.statusCode).toBe(403);
    expect(emailTrackingService[svc]).not.toHaveBeenCalled();
  });

  test('a platform role may still name another company', async () => {
    emailTrackingService.getBouncedEmails.mockResolvedValue([]);

    await call(emailTrackingController.getBouncedEmails, PLATFORM, {
      query: { companyId: VICTIM_CO },
    });

    expect(emailTrackingService.getBouncedEmails).toHaveBeenCalledWith(VICTIM_CO);
  });
});

// ──────────────────────── #1152 general document analytics ───────────────────

describe('#1152 getGeneralAnalytics must not report on other companies', () => {
  // Deliberately spans BOTH tenancy spellings this controller writes.
  const MINE_COMPANYID = {
    id: 'd1', companyId: MY_CO, accessLevel: 'company', status: 'active',
    category: 'Legal', size: 1024, uploadedBy: 'u2',
  };
  const MINE_OWNERCOMPANY = {
    id: 'd2', ownerCompany: MY_CO, accessLevel: 'company', status: 'active',
    category: 'Legal', size: 2048, uploadedBy: 'u2',
  };
  const THEIRS_PUBLIC = {
    id: 'd3', companyId: VICTIM_CO, accessLevel: 'public', status: 'active',
    category: 'Finance', size: 4096, uploadedBy: 'other',
  };

  const armDocs = () => {
    zerodbService.queryTable.mockResolvedValue({
      data: [MINE_COMPANYID, MINE_OWNERCOMPANY, THEIRS_PUBLIC],
    });
  };

  test('a company-scoped admin sees only its own documents', async () => {
    armDocs();

    const res = await call(documentController.getGeneralAnalytics, ADMIN, { query: {} });

    expect(res.statusCode).toBe(200);
    // Both of the caller's documents counted, the other tenant's excluded.
    expect(res.body.total_documents).toBe(2);
  });

  test('BOTH tenancy spellings count toward the caller\'s own totals', async () => {
    // The regression a single-field filter would have introduced: this
    // controller writes `companyId` on some paths and `ownerCompany` on others,
    // so scoping on either alone silently undercounts and the analytics are
    // quietly wrong behind a 200.
    armDocs();

    const res = await call(documentController.getGeneralAnalytics, ADMIN, { query: {} });

    expect(res.body.total_documents).toBe(2);
    // Both of the caller's documents are 'Legal'; the victim's is 'Finance'.
    // The type breakdown is the discriminating assertion here — total_storage_gb
    // is parseFloat'd to one decimal, so these byte sizes all round to 0 and it
    // cannot tell the cases apart.
    expect(res.body.document_types).toEqual({ Legal: 2 });
  });

  test('a client-named company is ignored for a non-platform caller', async () => {
    armDocs();

    const res = await call(documentController.getGeneralAnalytics, ADMIN, {
      query: { companyId: VICTIM_CO },
    });

    expect(res.body.total_documents).toBe(2);
  });

  test('a scopeless caller is refused, not given platform-wide analytics', async () => {
    armDocs();

    const res = await call(documentController.getGeneralAnalytics, SCOPELESS, { query: {} });

    expect(res.statusCode).toBe(403);
  });

  test('a non-admin does not get the other tenant\'s "public" document either', async () => {
    // The fourth copy of the access rule accepted accessLevel 'public' with no
    // company term — "public" means open WITHIN the company here (#1087).
    armDocs();

    const res = await call(documentController.getGeneralAnalytics, FOUNDER, { query: {} });

    expect(res.body.total_documents).toBe(2);
  });

  test('a platform role still sees across companies', async () => {
    armDocs();

    const res = await call(documentController.getGeneralAnalytics, PLATFORM, {
      query: { companyId: VICTIM_CO },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body.total_documents).toBe(3);
  });
});
