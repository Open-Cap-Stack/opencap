'use strict';

/**
 * Issue #1075 — documentTemplateController's by-ID handlers and
 * getCategories/searchTemplates were never reached by #988's companyId sweep.
 *
 * #988/#989 (PR #997) fixed exactly ONE function in this file — getTemplates —
 * by replacing `req.query.companyId` with resolveTargetCompanyId(req), and
 * #1030 then added the falsy-company refusal next to it. Every other handler
 * in the same file was left as it was:
 *
 *   TWO SHAPES OF GAP, both live on saas-backend/main when this was written:
 *
 *   1. SIX by-ID handlers with no ownership check of any kind — not even the
 *      override pattern #988 fixed, simply nothing between the route param and
 *      the service call:
 *        getTemplateById   cross-tenant READ of template content
 *        updateTemplate    cross-tenant WRITE
 *        deleteTemplate    cross-tenant DELETE, with ?hard=true permanent
 *        generateDocument  renders a legal document from another tenant's
 *                          template — a render path, not just a read
 *        previewTemplate   same content, via the sample-value renderer
 *        cloneTemplate     copies another tenant's template
 *
 *   2. getCategories and searchTemplates still destructure companyId straight
 *      out of req.query and hand it to the service unverified — the EXACT
 *      pattern #988 fixed, in the same file, one function away from the fix.
 *      Both are enumeration primitives: guess a companyId, learn another
 *      tenant's template taxonomy and counts, or search their library.
 *
 * TWO MORE THE ISSUE DID NOT NAME, FOUND WHILE FIXING IT
 *
 * Both are about where a template's tenancy COMES FROM rather than whether a
 * read is allowed, which is why an ownership check on the subject misses them:
 *
 *   3. createTemplate spreads `...req.body` and the service reads `companyId`
 *      off it (throwing only if it is absent). So a caller could simply
 *      declare `companyId` and mint a template inside another tenant's
 *      library. Birth-time assignment, the #1021/#1102/#1140/#1145/#1161
 *      class.
 *
 *   4. cloneTemplate copies `companyId` FROM THE SOURCE row
 *      (services/documentTemplateService.js: `companyId:
 *      sourceTemplate.companyId`). So cloning a victim's template did not
 *      merely steal the content — it created a brand-new row owned by the
 *      VICTIM, with the attacker as createdBy. Fixing the read gap on
 *      cloneTemplate happens to close this too, which is why the clone test
 *      below asserts the resulting owner and not just the refusal.
 *
 * WHY 404 AND NOT 403
 *
 * Template ids are service-generated strings, so a distinguishable 403 would
 * confirm which ids name real templates somewhere on the platform. Absent and
 * not-yours are deliberately indistinguishable, which needs the DECISION
 * without the response — isCompanyScopeSatisfied, the export the #984 split
 * created for this, rather than assertCompanyOwnership's 403 or yet another
 * inline copy of the comparison (this file has already paid for one local
 * copy: the SCOPE_ADMIN_ROLES literal that #1007/#1008 had to centralise).
 *
 * EVERY DENY CASE BELOW WAS CONFIRMED TO FAIL AGAINST THE PRE-FIX CONTROLLER.
 */

process.env.SKIP_DB_SETUP = 'true';

const documentTemplateService = require('../../services/documentTemplateService');

jest.mock('../../services/documentTemplateService');

const controller = require('../../controllers/documentTemplateController');

const CALLER_COMPANY = 'acme-corp';
const VICTIM_COMPANY = 'spacetime-industries';

/** founder: privileged, but company-scoped post-#1007. */
const makeReq = (over = {}) => ({
  body: {},
  params: {},
  query: {},
  user: { _id: 'u1', userId: 'u1', companyId: CALLER_COMPANY, role: 'founder' },
  ...over,
});

const makeRes = () => {
  const res = {};
  res.json = jest.fn().mockReturnValue(res);
  res.status = jest.fn().mockReturnValue(res);
  return res;
};

const statusOf = (res) => res.status.mock.calls.map(([c]) => c);
const bodyText = (res) => JSON.stringify(res.json.mock.calls);

const victimTemplate = (over = {}) => ({
  templateId: 'TPL-VICTIM',
  companyId: VICTIM_COMPANY,
  name: 'Series A SPA',
  category: 'legal',
  content: 'CONFIDENTIAL: {{investorName}} acquires {{shares}} shares',
  ...over,
});

const ownTemplate = (over = {}) => ({
  templateId: 'TPL-MINE',
  companyId: CALLER_COMPANY,
  name: 'My NDA',
  category: 'legal',
  content: 'Hello {{name}}',
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
});

// ===========================================================================
// Gap 1 — the six by-ID handlers
// ===========================================================================

describe('#1075 getTemplateById', () => {
  it("refuses another company's template, 404 not 403", async () => {
    documentTemplateService.getTemplateById.mockResolvedValue(victimTemplate());

    const req = makeReq({ params: { id: 'TPL-VICTIM' } });
    const res = makeRes();
    await controller.getTemplateById(req, res);

    expect(statusOf(res)).toContain(404);
    expect(statusOf(res)).not.toContain(403);
    expect(statusOf(res)).not.toContain(200);
    // The template CONTENT is the sensitive part — assert it never reached
    // the body, not merely that the status was right.
    expect(bodyText(res)).not.toContain('CONFIDENTIAL');
    expect(bodyText(res)).not.toContain('Series A SPA');
  });

  it('still serves the caller their own template', async () => {
    // The control. A scoping fix that denies everything is an outage wearing
    // a fix's clothes, and an all-denied suite looks identical to a correct
    // one.
    documentTemplateService.getTemplateById.mockResolvedValue(ownTemplate());

    const req = makeReq({ params: { id: 'TPL-MINE' } });
    const res = makeRes();
    await controller.getTemplateById(req, res);

    expect(statusOf(res)).toContain(200);
    expect(bodyText(res)).toContain('My NDA');
  });

  it('still 404s a genuinely absent template', async () => {
    documentTemplateService.getTemplateById.mockResolvedValue(null);

    const req = makeReq({ params: { id: 'TPL-NOPE' } });
    const res = makeRes();
    await controller.getTemplateById(req, res);

    expect(statusOf(res)).toContain(404);
  });

  it('refuses a template with NO resolvable tenancy (#970)', async () => {
    // "null matches everything" — the class fixed across #845/#846/#848/#849
    // and then in the shared gate. Unlike report-library templates (#918),
    // DocumentTemplate REQUIRES companyId at creation
    // (documentTemplateService.createTemplate throws without it), so an
    // untenanted row here is corrupt data, not a shared default — deny.
    documentTemplateService.getTemplateById.mockResolvedValue({
      templateId: 'TPL-ORPHAN',
      name: 'Legacy',
    });

    const req = makeReq({ params: { id: 'TPL-ORPHAN' } });
    const res = makeRes();
    await controller.getTemplateById(req, res);

    expect(statusOf(res)).toContain(404);
    expect(statusOf(res)).not.toContain(200);
  });

  it('lets a super_admin cross companies', async () => {
    documentTemplateService.getTemplateById.mockResolvedValue(victimTemplate());

    const req = makeReq({
      params: { id: 'TPL-VICTIM' },
      user: { _id: 'u', userId: 'u', companyId: 'ainative-studio', role: 'super_admin' },
    });
    const res = makeRes();
    await controller.getTemplateById(req, res);

    expect(statusOf(res)).toContain(200);
  });

  it('does NOT let a plain `admin` cross companies (#1007)', async () => {
    // The distinction most often got wrong, and the reason this file's own
    // local SCOPE_ADMIN_ROLES literal had to be centralised in #1007/#1008:
    // `admin` is COMPANY-scoped, only super_admin is platform-wide.
    documentTemplateService.getTemplateById.mockResolvedValue(victimTemplate());

    const req = makeReq({
      params: { id: 'TPL-VICTIM' },
      user: { _id: 'u', userId: 'u', companyId: CALLER_COMPANY, role: 'admin' },
    });
    const res = makeRes();
    await controller.getTemplateById(req, res);

    expect(statusOf(res)).toContain(404);
    expect(statusOf(res)).not.toContain(200);
  });
});

describe('#1075 updateTemplate', () => {
  it("never reaches the write for another company's template", async () => {
    documentTemplateService.getTemplateById.mockResolvedValue(victimTemplate());
    documentTemplateService.updateTemplate.mockResolvedValue(victimTemplate());

    const req = makeReq({ params: { id: 'TPL-VICTIM' }, body: { name: 'pwned' } });
    const res = makeRes();
    await controller.updateTemplate(req, res);

    expect(statusOf(res)).toContain(404);
    // Load-bearing: a handler that 404s on the RESPONSE while still having
    // performed the write is not fixed, and the status alone cannot tell the
    // two apart.
    expect(documentTemplateService.updateTemplate).not.toHaveBeenCalled();
  });

  it('still updates the caller’s own template', async () => {
    documentTemplateService.getTemplateById.mockResolvedValue(ownTemplate());
    documentTemplateService.updateTemplate.mockResolvedValue(ownTemplate({ name: 'v2' }));

    const req = makeReq({ params: { id: 'TPL-MINE' }, body: { name: 'v2' } });
    const res = makeRes();
    await controller.updateTemplate(req, res);

    expect(statusOf(res)).toContain(200);
    expect(documentTemplateService.updateTemplate).toHaveBeenCalled();
  });

  it('never writes a client-supplied companyId (#1161 reassignment)', async () => {
    documentTemplateService.getTemplateById.mockResolvedValue(ownTemplate());
    documentTemplateService.updateTemplate.mockResolvedValue(ownTemplate());

    const req = makeReq({
      params: { id: 'TPL-MINE' },
      body: { name: 'ok', companyId: VICTIM_COMPANY, ownerCompany: VICTIM_COMPANY },
    });
    const res = makeRes();
    await controller.updateTemplate(req, res);

    const written = documentTemplateService.updateTemplate.mock.calls[0][1];
    // Reassignment is worse than a read leak and self-legitimising: after the
    // move, every later ownership comparison agrees the new owner is correct,
    // so no later refusal ever surfaces it.
    expect(written).not.toHaveProperty('companyId');
    expect(written).not.toHaveProperty('ownerCompany');
  });
});

describe('#1075 deleteTemplate', () => {
  it("never reaches the delete for another company's template", async () => {
    documentTemplateService.getTemplateById.mockResolvedValue(victimTemplate());
    documentTemplateService.deleteTemplate.mockResolvedValue({ deleted: true });

    const req = makeReq({ params: { id: 'TPL-VICTIM' } });
    const res = makeRes();
    await controller.deleteTemplate(req, res);

    expect(statusOf(res)).toContain(404);
    expect(documentTemplateService.deleteTemplate).not.toHaveBeenCalled();
  });

  it("never reaches the HARD delete for another company's template", async () => {
    // ?hard=true is permanent and unrecoverable, so it gets its own case
    // rather than relying on the soft-delete one above.
    documentTemplateService.getTemplateById.mockResolvedValue(victimTemplate());
    documentTemplateService.deleteTemplate.mockResolvedValue({ deleted: true });

    const req = makeReq({ params: { id: 'TPL-VICTIM' }, query: { hard: 'true' } });
    const res = makeRes();
    await controller.deleteTemplate(req, res);

    expect(statusOf(res)).toContain(404);
    expect(documentTemplateService.deleteTemplate).not.toHaveBeenCalled();
  });

  it('still soft-deletes the caller’s own template', async () => {
    documentTemplateService.getTemplateById.mockResolvedValue(ownTemplate());
    documentTemplateService.deleteTemplate.mockResolvedValue({ deleted: true });

    const req = makeReq({ params: { id: 'TPL-MINE' } });
    const res = makeRes();
    await controller.deleteTemplate(req, res);

    expect(statusOf(res)).toContain(200);
    expect(documentTemplateService.deleteTemplate).toHaveBeenCalledWith(
      'TPL-MINE',
      { hard: false }
    );
  });

  it('still hard-deletes the caller’s own template when asked', async () => {
    documentTemplateService.getTemplateById.mockResolvedValue(ownTemplate());
    documentTemplateService.deleteTemplate.mockResolvedValue({ deleted: true });

    const req = makeReq({ params: { id: 'TPL-MINE' }, query: { hard: 'true' } });
    const res = makeRes();
    await controller.deleteTemplate(req, res);

    expect(statusOf(res)).toContain(200);
    expect(documentTemplateService.deleteTemplate).toHaveBeenCalledWith(
      'TPL-MINE',
      { hard: true }
    );
  });
});

describe('#1075 generateDocument — a render path, not just a read', () => {
  it("refuses to render another company's template", async () => {
    // Worse than getTemplateById: this substitutes variables into a legal
    // document template and returns the rendered result, so the leak arrives
    // as a finished document rather than a raw row.
    documentTemplateService.getTemplateById.mockResolvedValue(victimTemplate());
    documentTemplateService.generateDocument.mockResolvedValue({
      content: 'CONFIDENTIAL: Mallory acquires 1000 shares',
    });

    const req = makeReq({
      params: { id: 'TPL-VICTIM' },
      body: { variables: { investorName: 'Mallory', shares: '1000' } },
    });
    const res = makeRes();
    await controller.generateDocument(req, res);

    expect(statusOf(res)).toContain(404);
    expect(documentTemplateService.generateDocument).not.toHaveBeenCalled();
    expect(bodyText(res)).not.toContain('CONFIDENTIAL');
  });

  it('still renders the caller’s own template', async () => {
    documentTemplateService.getTemplateById.mockResolvedValue(ownTemplate());
    documentTemplateService.generateDocument.mockResolvedValue({ content: 'Hello Bob' });

    const req = makeReq({
      params: { id: 'TPL-MINE' },
      body: { variables: { name: 'Bob' } },
    });
    const res = makeRes();
    await controller.generateDocument(req, res);

    expect(statusOf(res)).toContain(200);
    expect(bodyText(res)).toContain('Hello Bob');
  });

  it('still surfaces a missing-variables 400 for an owned template', async () => {
    // The ownership pre-check must not swallow the handler's own error
    // mapping — a guard that collapses every failure to 404 breaks clients.
    documentTemplateService.getTemplateById.mockResolvedValue(ownTemplate());
    documentTemplateService.generateDocument.mockRejectedValue(
      new Error('Missing required variables: name')
    );

    const req = makeReq({ params: { id: 'TPL-MINE' }, body: { variables: {} } });
    const res = makeRes();
    await controller.generateDocument(req, res);

    expect(statusOf(res)).toContain(400);
  });
});

describe('#1075 previewTemplate', () => {
  it("refuses to preview another company's template", async () => {
    documentTemplateService.getTemplateById.mockResolvedValue(victimTemplate());
    documentTemplateService.previewTemplate.mockResolvedValue({
      content: 'CONFIDENTIAL: Sample acquires 100 shares',
    });

    const req = makeReq({ params: { id: 'TPL-VICTIM' } });
    const res = makeRes();
    await controller.previewTemplate(req, res);

    expect(statusOf(res)).toContain(404);
    expect(documentTemplateService.previewTemplate).not.toHaveBeenCalled();
    expect(bodyText(res)).not.toContain('CONFIDENTIAL');
  });

  it('still previews the caller’s own template', async () => {
    documentTemplateService.getTemplateById.mockResolvedValue(ownTemplate());
    documentTemplateService.previewTemplate.mockResolvedValue({ content: 'Hello Sample' });

    const req = makeReq({ params: { id: 'TPL-MINE' } });
    const res = makeRes();
    await controller.previewTemplate(req, res);

    expect(statusOf(res)).toContain(200);
  });
});

describe('#1075 cloneTemplate — and gap 4, the inherited owner', () => {
  it("refuses to clone another company's template", async () => {
    documentTemplateService.getTemplateById.mockResolvedValue(victimTemplate());
    documentTemplateService.cloneTemplate.mockResolvedValue(victimTemplate());

    const req = makeReq({ params: { id: 'TPL-VICTIM' }, body: { name: 'Mine now' } });
    const res = makeRes();
    await controller.cloneTemplate(req, res);

    expect(statusOf(res)).toContain(404);
    expect(statusOf(res)).not.toContain(201);
    expect(documentTemplateService.cloneTemplate).not.toHaveBeenCalled();
  });

  it('still clones the caller’s own template, and the clone stays theirs', async () => {
    // Gap 4: documentTemplateService.cloneTemplate sets
    // `companyId: sourceTemplate.companyId`, so the clone's owner is
    // inherited from the SOURCE, not the caller. With the source now
    // guaranteed to be the caller's, that inheritance is correct — asserted
    // here so the property is pinned rather than merely implied, since a
    // future change to clone "into" the caller's company would otherwise
    // silently alter who owns a clone.
    documentTemplateService.getTemplateById.mockResolvedValue(ownTemplate());
    documentTemplateService.cloneTemplate.mockResolvedValue(
      ownTemplate({ templateId: 'TPL-CLONE', name: 'Copy of My NDA' })
    );

    const req = makeReq({ params: { id: 'TPL-MINE' }, body: { name: 'Copy of My NDA' } });
    const res = makeRes();
    await controller.cloneTemplate(req, res);

    expect(statusOf(res)).toContain(201);
    expect(documentTemplateService.cloneTemplate).toHaveBeenCalled();
    const created = res.json.mock.calls[0][0];
    expect(created.companyId).toBe(CALLER_COMPANY);
  });
});

// ===========================================================================
// Gap 2 — raw req.query.companyId, the #988 pattern one function away
// ===========================================================================

describe('#1075 getCategories — raw query companyId', () => {
  it('ignores a client-supplied companyId and uses the JWT company', async () => {
    documentTemplateService.getCategoriesWithCounts.mockResolvedValue([
      { category: 'legal', count: 2 },
    ]);

    const req = makeReq({ query: { companyId: VICTIM_COMPANY } });
    const res = makeRes();
    await controller.getCategories(req, res);

    // Pre-fix this enumerated the victim's template taxonomy AND counts by
    // guessing a companyId.
    expect(documentTemplateService.getCategoriesWithCounts).not.toHaveBeenCalledWith(
      VICTIM_COMPANY
    );
    expect(documentTemplateService.getCategoriesWithCounts).toHaveBeenCalledWith(
      CALLER_COMPANY
    );
  });

  it('lets a super_admin target another company explicitly', async () => {
    // resolveTargetCompanyId honours an override for platform roles only —
    // the same contract getTemplates got in #988, applied here.
    documentTemplateService.getCategoriesWithCounts.mockResolvedValue([]);

    const req = makeReq({
      query: { companyId: VICTIM_COMPANY },
      user: { _id: 'u', userId: 'u', companyId: 'ainative-studio', role: 'super_admin' },
    });
    const res = makeRes();
    await controller.getCategories(req, res);

    expect(documentTemplateService.getCategoriesWithCounts).toHaveBeenCalledWith(
      VICTIM_COMPANY
    );
  });

  it('still returns the global category list when no company is in play', async () => {
    // The static taxonomy branch is not tenant data, so it must keep working.
    documentTemplateService.getCategories.mockReturnValue(['legal', 'hr', 'finance']);
    documentTemplateService.getCategoriesWithCounts.mockResolvedValue([]);

    const req = makeReq({
      query: {},
      user: { _id: 'u', userId: 'u', companyId: null, role: 'super_admin' },
    });
    const res = makeRes();
    await controller.getCategories(req, res);

    expect(statusOf(res)).toContain(200);
    expect(bodyText(res)).toContain('legal');
  });
});

describe('#1075 searchTemplates — raw query companyId', () => {
  it('ignores a client-supplied companyId and searches only the JWT company', async () => {
    documentTemplateService.searchTemplates.mockResolvedValue({
      templates: [],
      count: 0,
      searchTerm: 'spa',
    });

    const req = makeReq({ query: { companyId: VICTIM_COMPANY, q: 'spa' } });
    const res = makeRes();
    await controller.searchTemplates(req, res);

    expect(documentTemplateService.searchTemplates).not.toHaveBeenCalledWith(
      VICTIM_COMPANY,
      expect.anything(),
      expect.anything()
    );
    expect(documentTemplateService.searchTemplates).toHaveBeenCalledWith(
      CALLER_COMPANY,
      'spa',
      expect.any(Object)
    );
  });

  it('refuses rather than searching every tenant when no company resolves (#1030)', async () => {
    // documentTemplateService.searchTemplates puts companyId into the query
    // object unconditionally, so a FALSY company does not mean "no filter"
    // the way getTemplates did — but relying on that is relying on an
    // adapter implementation detail. #1030's lesson from getTemplates in this
    // same file: refuse the absence explicitly instead.
    documentTemplateService.searchTemplates.mockResolvedValue({
      templates: [{ templateId: 'X' }],
      count: 1,
    });

    const req = makeReq({
      query: { q: 'spa' },
      user: { _id: 'u', userId: 'u', companyId: null, role: 'founder' },
    });
    const res = makeRes();
    await controller.searchTemplates(req, res);

    expect(documentTemplateService.searchTemplates).not.toHaveBeenCalled();
    expect(bodyText(res)).not.toContain('"templateId":"X"');
  });

  it('still requires a search term before doing anything', async () => {
    const req = makeReq({ query: { q: '' } });
    const res = makeRes();
    await controller.searchTemplates(req, res);

    expect(statusOf(res)).toContain(400);
  });
});

// ===========================================================================
// Gap 3 — createTemplate's birth-time tenancy
// ===========================================================================

describe('#1075 createTemplate — birth-time tenancy (gap 3)', () => {
  it('pins companyId from the JWT, ignoring the body', async () => {
    // documentTemplateService.createTemplate reads companyId off the payload
    // and only throws if it is ABSENT — it never checks whose it is. So a
    // caller could declare the owner and mint a template straight into
    // another tenant's library. The row then looks legitimately owned, which
    // is what makes birth-time assignment the hardest of these to detect
    // after the fact.
    documentTemplateService.createTemplate.mockResolvedValue(ownTemplate());

    const req = makeReq({
      body: { name: 'T', category: 'legal', content: 'x', companyId: VICTIM_COMPANY },
    });
    const res = makeRes();
    await controller.createTemplate(req, res);

    const sent = documentTemplateService.createTemplate.mock.calls[0][0];
    expect(sent.companyId).toBe(CALLER_COMPANY);
  });

  it('still lets a super_admin create on behalf of another company', async () => {
    documentTemplateService.createTemplate.mockResolvedValue(victimTemplate());

    const req = makeReq({
      body: { name: 'T', category: 'legal', content: 'x', companyId: VICTIM_COMPANY },
      user: { _id: 'u', userId: 'u', companyId: 'ainative-studio', role: 'super_admin' },
    });
    const res = makeRes();
    await controller.createTemplate(req, res);

    const sent = documentTemplateService.createTemplate.mock.calls[0][0];
    expect(sent.companyId).toBe(VICTIM_COMPANY);
  });

  it('still creates normally with no companyId in the body', async () => {
    documentTemplateService.createTemplate.mockResolvedValue(ownTemplate());

    const req = makeReq({ body: { name: 'T', category: 'legal', content: 'x' } });
    const res = makeRes();
    await controller.createTemplate(req, res);

    expect(statusOf(res)).toContain(201);
    expect(documentTemplateService.createTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: CALLER_COMPANY })
    );
  });
});

// ===========================================================================
// The #988 fix that was already here must stay
// ===========================================================================

describe('#1075 getTemplates keeps its #988/#1030 behaviour', () => {
  it('still pins the company and still refuses the falsy-company case', async () => {
    // Pinned so this sweep cannot regress the one function that was already
    // fixed — the whole point of #1075 is that a partial sweep is easy to
    // repeat in the other direction.
    documentTemplateService.getTemplates.mockResolvedValue({ templates: [], count: 0 });

    const req = makeReq({ query: { companyId: VICTIM_COMPANY } });
    const res = makeRes();
    await controller.getTemplates(req, res);

    expect(documentTemplateService.getTemplates).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: CALLER_COMPANY })
    );

    jest.clearAllMocks();
    const req2 = makeReq({
      query: {},
      user: { _id: 'u', userId: 'u', companyId: null, role: 'founder' },
    });
    const res2 = makeRes();
    await controller.getTemplates(req2, res2);

    expect(documentTemplateService.getTemplates).not.toHaveBeenCalled();
  });
});
