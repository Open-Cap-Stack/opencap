'use strict';

/**
 * Issue #918 — Report Library (categories/templates/shares) had no
 * company-ownership check anywhere.
 *
 * `grep -c companyId controllers/reportLibraryController.js` -> 0.
 * `grep -c companyId services/reportLibraryService.js` -> 0. Neither file
 * referenced a tenant field under any spelling.
 *
 * THE ROLE GATE WAS DECORATIVE
 *
 * All 14 routes in routes/v1/reportLibraryRoutes.js carried the SAME
 * nine-role list — super_admin, admin, founder, accountant, manager,
 * service_provider, investor, employee, client. That is every role the system
 * has, so `hasRole` established only "is authenticated", never "may do this".
 * It gave `investor`, `employee` and `client` the same destructive rights over
 * the library as a founder.
 *
 * THREE DIFFERENT RESOURCES, THREE DIFFERENT CORRECT ANSWERS
 *
 * The issue asked whether the library is global or per-company and left it
 * open. Answering it wrongly in either direction causes a bug, so the evidence:
 *
 *   CATEGORIES are genuinely GLOBAL. The service ships DEFAULT_CATEGORIES with
 *   fixed slugs (financial/compliance/operational/equity/investor/custom), and
 *   `initializeDefaultCategories` dedupes on `findOne({ slug })` with no tenant
 *   term. Adding a company term to categories would make that initializer
 *   create six more rows per company and would renumber a shared taxonomy —
 *   so per-company scoping here would be the bug, not the fix. What was
 *   genuinely wrong is that ANY role could mutate that shared taxonomy. The
 *   fix is therefore an AUTHORISATION fix (writes become platform-only), not a
 *   scoping one. Reads stay open: a global taxonomy is meant to be readable.
 *
 *   TEMPLATES are per-company, but with a global default set. They are only
 *   ever created through this service, so they carry whatever this code
 *   writes — which until now was nothing. They now get `ownerCompany` pinned
 *   from the JWT on create, and a template with NO owner is treated as a
 *   shared system template: readable by all, mutable by platform roles only.
 *   That distinction is what makes the fix deployable against existing rows,
 *   every one of which predates the field.
 *
 *   SHARES are unambiguously per-company. `GeneratedReport` rows already carry
 *   `companyId` (written by bulkReportsService._generateReport), so the report
 *   behind a share has a real owner to compare against. This is the only one
 *   of the three where the pre-existing data supports a hard scoping check.
 *
 * WHY shareReport WAS THE WORST OF THEM
 *
 * It took a `reportId` straight from the path, confirmed only that SOME row
 * existed with that id, and created a share emailing that report to attacker-
 * supplied recipients. So it was not merely a read leak: it was an
 * exfiltration primitive that made the platform itself deliver another
 * tenant's report to an arbitrary address, with `sharedBy` honestly recording
 * the attacker.
 *
 * `validateShareAccess` is the enumeration primitive the issue flagged: any
 * caller could probe arbitrary shareId+email pairs. It is now scoped to shares
 * on the caller's own reports.
 *
 * EVERY DENY CASE BELOW WAS CONFIRMED TO FAIL AGAINST THE PRE-FIX CONTROLLER.
 */

process.env.SKIP_DB_SETUP = 'true';

const ReportLibraryService = require('../../services/reportLibraryService');

jest.mock('../../services/reportLibraryService');

const controller = require('../../controllers/reportLibraryController');

const CALLER_COMPANY = 'acme-corp';
const VICTIM_COMPANY = 'spacetime-industries';

/** founder: privileged, but company-scoped post-#1007. */
const makeReq = (over = {}) => ({
  body: {},
  params: {},
  query: {},
  user: { userId: 'user-1', companyId: CALLER_COMPANY, role: 'founder' },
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
  templateId: 'TPL-VICTIM1',
  name: 'Board Deck Template',
  categoryId: 'CAT-FIN',
  ownerCompany: VICTIM_COMPANY,
  ...over,
});

const ownTemplate = (over = {}) => ({
  templateId: 'TPL-MINE01',
  name: 'My Template',
  categoryId: 'CAT-FIN',
  ownerCompany: CALLER_COMPANY,
  ...over,
});

/** A pre-#918 row: no owner at all. Treated as a shared system template. */
const systemTemplate = (over = {}) => ({
  templateId: 'TPL-SYSTEM',
  name: 'Standard Balance Sheet',
  categoryId: 'CAT-FIN',
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
});

// ===========================================================================
// Templates — read side
// ===========================================================================

describe('#918 getTemplateById', () => {
  it("refuses another company's template, 404 not 403", async () => {
    ReportLibraryService.getTemplateById.mockResolvedValue(victimTemplate());

    const req = makeReq({ params: { templateId: 'TPL-VICTIM1' } });
    const res = makeRes();
    await controller.getTemplateById(req, res);

    expect(statusOf(res)).toContain(404);
    // Template ids are short (TPL- + 8 hex). A distinguishable 403 would turn
    // this into an oracle for which ids are real somewhere on the platform.
    expect(statusOf(res)).not.toContain(403);
    expect(statusOf(res)).not.toContain(200);
    expect(bodyText(res)).not.toContain('Board Deck Template');
  });

  it('still serves the caller their own template', async () => {
    // The control: a scoping fix that denies everything is an outage wearing a
    // fix's clothes, and an all-denied suite looks identical to a correct one.
    ReportLibraryService.getTemplateById.mockResolvedValue(ownTemplate());

    const req = makeReq({ params: { templateId: 'TPL-MINE01' } });
    const res = makeRes();
    await controller.getTemplateById(req, res);

    expect(statusOf(res)).toContain(200);
    expect(bodyText(res)).toContain('My Template');
  });

  it('still serves an unowned SYSTEM template to everyone', async () => {
    // Load-bearing for deployability. Every ReportTemplate row that exists
    // today predates ownerCompany, so if an absent owner meant "deny", this
    // fix would blank the template library for all tenants on deploy. Note
    // this is the deliberate OPPOSITE of the #970 rule applied to folders in
    // #914 — there, an untenanted row is denied. The difference is that
    // folders are always tenant-owned, whereas this table legitimately holds
    // a shared default set, so absence of an owner is meaningful here and is
    // merely missing data there.
    ReportLibraryService.getTemplateById.mockResolvedValue(systemTemplate());

    const req = makeReq({ params: { templateId: 'TPL-SYSTEM' } });
    const res = makeRes();
    await controller.getTemplateById(req, res);

    expect(statusOf(res)).toContain(200);
  });

  it('still 404s a genuinely absent template', async () => {
    ReportLibraryService.getTemplateById.mockResolvedValue(null);

    const req = makeReq({ params: { templateId: 'TPL-NOPE00' } });
    const res = makeRes();
    await controller.getTemplateById(req, res);

    expect(statusOf(res)).toContain(404);
  });

  it('lets a super_admin cross companies', async () => {
    ReportLibraryService.getTemplateById.mockResolvedValue(victimTemplate());

    const req = makeReq({
      params: { templateId: 'TPL-VICTIM1' },
      user: { userId: 'u', companyId: 'ainative-studio', role: 'super_admin' },
    });
    const res = makeRes();
    await controller.getTemplateById(req, res);

    expect(statusOf(res)).toContain(200);
  });

  it('does NOT let a plain `admin` cross companies (#1007)', async () => {
    // `admin` is COMPANY-scoped; only super_admin is platform-wide. A fix
    // built on a stale local ADMIN_ROLES copy passes every other case here
    // and fails exactly this one.
    ReportLibraryService.getTemplateById.mockResolvedValue(victimTemplate());

    const req = makeReq({
      params: { templateId: 'TPL-VICTIM1' },
      user: { userId: 'u', companyId: CALLER_COMPANY, role: 'admin' },
    });
    const res = makeRes();
    await controller.getTemplateById(req, res);

    expect(statusOf(res)).toContain(404);
    expect(statusOf(res)).not.toContain(200);
  });
});

describe('#918 getTemplates / getLibrary list scoping', () => {
  it('getTemplates filters out other companies’ templates', async () => {
    ReportLibraryService.getTemplates.mockResolvedValue([
      ownTemplate(),
      victimTemplate(),
      systemTemplate(),
    ]);

    const req = makeReq();
    const res = makeRes();
    await controller.getTemplates(req, res);

    expect(statusOf(res)).toContain(200);
    const text = bodyText(res);
    expect(text).toContain('My Template');
    // Shared defaults stay visible...
    expect(text).toContain('Standard Balance Sheet');
    // ...the other tenant's does not.
    expect(text).not.toContain('Board Deck Template');
  });

  it('getTemplates reports a count matching what it actually returned', async () => {
    // Filtering a list but returning the pre-filter count leaks the size of
    // other tenants' data and breaks client paging. Cheap to get wrong.
    ReportLibraryService.getTemplates.mockResolvedValue([
      ownTemplate(),
      victimTemplate(),
      victimTemplate({ templateId: 'TPL-VICTIM2' }),
    ]);

    const req = makeReq();
    const res = makeRes();
    await controller.getTemplates(req, res);

    const payload = res.json.mock.calls[0][0];
    expect(payload.data).toHaveLength(1);
    expect(payload.count).toBe(1);
  });

  it('getLibrary filters its reports array and fixes reportCount', async () => {
    ReportLibraryService.getLibrary.mockResolvedValue({
      categories: [{ categoryId: 'CAT-FIN', name: 'Financial Reports', reportCount: 3 }],
      reports: [ownTemplate(), victimTemplate(), victimTemplate({ templateId: 'TPL-V2' })],
      totalCount: 3,
    });

    const req = makeReq();
    const res = makeRes();
    await controller.getLibrary(req, res);

    const lib = res.json.mock.calls[0][0].data;
    expect(lib.reports).toHaveLength(1);
    expect(lib.totalCount).toBe(1);
    // The per-category rollup is computed from the templates and must be
    // recomputed after filtering, or the UI shows "3 reports" above a list of
    // one — itself a disclosure of how many the other tenants hold.
    expect(lib.categories[0].reportCount).toBe(1);
    expect(JSON.stringify(lib)).not.toContain('Board Deck Template');
  });

  it('getLibrary keeps unowned system templates visible', async () => {
    ReportLibraryService.getLibrary.mockResolvedValue({
      categories: [{ categoryId: 'CAT-FIN', name: 'Financial', reportCount: 2 }],
      reports: [systemTemplate(), victimTemplate()],
      totalCount: 2,
    });

    const req = makeReq();
    const res = makeRes();
    await controller.getLibrary(req, res);

    const lib = res.json.mock.calls[0][0].data;
    expect(lib.reports).toHaveLength(1);
    expect(JSON.stringify(lib)).toContain('Standard Balance Sheet');
  });
});

// ===========================================================================
// Templates — write side
// ===========================================================================

describe('#918 createTemplate', () => {
  it('pins ownerCompany from the JWT', async () => {
    ReportLibraryService.createTemplate.mockResolvedValue(ownTemplate());

    const req = makeReq({ body: { name: 'T', categoryId: 'CAT-FIN' } });
    const res = makeRes();
    await controller.createTemplate(req, res);

    expect(statusOf(res)).toContain(201);
    expect(ReportLibraryService.createTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ ownerCompany: CALLER_COMPANY })
    );
  });

  it('ignores a client-supplied ownerCompany', async () => {
    // This handler passed `req.body` straight through, so the client could
    // simply declare the owner. Birth-time assignment is the cheapest place
    // to get tenancy wrong and the hardest to detect later, because the row
    // then looks legitimately owned.
    ReportLibraryService.createTemplate.mockResolvedValue(ownTemplate());

    const req = makeReq({
      body: {
        name: 'T',
        categoryId: 'CAT-FIN',
        ownerCompany: VICTIM_COMPANY,
        companyId: VICTIM_COMPANY,
      },
    });
    const res = makeRes();
    await controller.createTemplate(req, res);

    const sent = ReportLibraryService.createTemplate.mock.calls[0][0];
    expect(sent.ownerCompany).toBe(CALLER_COMPANY);
    expect(sent.companyId).toBeUndefined();
  });
});

describe('#918 updateTemplate', () => {
  it("never reaches the write for another company's template", async () => {
    ReportLibraryService.getTemplateById.mockResolvedValue(victimTemplate());
    ReportLibraryService.updateTemplate.mockResolvedValue(victimTemplate());

    const req = makeReq({
      params: { templateId: 'TPL-VICTIM1' },
      body: { name: 'pwned' },
    });
    const res = makeRes();
    await controller.updateTemplate(req, res);

    expect(statusOf(res)).toContain(404);
    // The load-bearing assertion: a handler that 404s on the RESPONSE while
    // still having performed the write is not fixed, and the status code
    // alone cannot tell the two apart.
    expect(ReportLibraryService.updateTemplate).not.toHaveBeenCalled();
  });

  it('still updates the caller’s own template', async () => {
    ReportLibraryService.getTemplateById.mockResolvedValue(ownTemplate());
    ReportLibraryService.updateTemplate.mockResolvedValue(ownTemplate({ name: 'v2' }));

    const req = makeReq({ params: { templateId: 'TPL-MINE01' }, body: { name: 'v2' } });
    const res = makeRes();
    await controller.updateTemplate(req, res);

    expect(statusOf(res)).toContain(200);
    expect(ReportLibraryService.updateTemplate).toHaveBeenCalled();
  });

  it('refuses a NON-platform caller mutating a shared system template', async () => {
    // The flip side of making unowned templates globally readable: if "no
    // owner" also meant "anyone may edit", the fix would hand every tenant
    // write access to the shared default set — trading a per-tenant leak for
    // a platform-wide one. Readable by all, mutable by platform only.
    ReportLibraryService.getTemplateById.mockResolvedValue(systemTemplate());

    const req = makeReq({ params: { templateId: 'TPL-SYSTEM' }, body: { name: 'x' } });
    const res = makeRes();
    await controller.updateTemplate(req, res);

    expect(statusOf(res)).toContain(403);
    expect(ReportLibraryService.updateTemplate).not.toHaveBeenCalled();
  });

  it('lets a super_admin mutate a shared system template', async () => {
    ReportLibraryService.getTemplateById.mockResolvedValue(systemTemplate());
    ReportLibraryService.updateTemplate.mockResolvedValue(systemTemplate({ name: 'x' }));

    const req = makeReq({
      params: { templateId: 'TPL-SYSTEM' },
      body: { name: 'x' },
      user: { userId: 'u', companyId: 'ainative-studio', role: 'super_admin' },
    });
    const res = makeRes();
    await controller.updateTemplate(req, res);

    expect(statusOf(res)).toContain(200);
  });

  it('never writes a client-supplied ownerCompany (#1161 reassignment)', async () => {
    ReportLibraryService.getTemplateById.mockResolvedValue(ownTemplate());
    ReportLibraryService.updateTemplate.mockResolvedValue(ownTemplate());

    const req = makeReq({
      params: { templateId: 'TPL-MINE01' },
      body: { name: 'ok', ownerCompany: VICTIM_COMPANY, companyId: VICTIM_COMPANY },
    });
    const res = makeRes();
    await controller.updateTemplate(req, res);

    const written = ReportLibraryService.updateTemplate.mock.calls[0][1];
    // Reassignment is worse than a read leak and self-legitimising: after the
    // move, every later ownership comparison agrees the new owner is correct,
    // so no subsequent refusal ever surfaces it.
    expect(written).not.toHaveProperty('ownerCompany');
    expect(written).not.toHaveProperty('companyId');
  });
});

describe('#918 deleteTemplate', () => {
  it("never reaches the delete for another company's template", async () => {
    ReportLibraryService.getTemplateById.mockResolvedValue(victimTemplate());
    ReportLibraryService.deleteTemplate.mockResolvedValue({ deleted: 1 });

    const req = makeReq({ params: { templateId: 'TPL-VICTIM1' } });
    const res = makeRes();
    await controller.deleteTemplate(req, res);

    expect(statusOf(res)).toContain(404);
    // Irreversible, so the "did not call" assertion carries the weight.
    expect(ReportLibraryService.deleteTemplate).not.toHaveBeenCalled();
  });

  it('refuses a non-platform caller deleting a shared system template', async () => {
    ReportLibraryService.getTemplateById.mockResolvedValue(systemTemplate());

    const req = makeReq({ params: { templateId: 'TPL-SYSTEM' } });
    const res = makeRes();
    await controller.deleteTemplate(req, res);

    expect(statusOf(res)).toContain(403);
    expect(ReportLibraryService.deleteTemplate).not.toHaveBeenCalled();
  });

  it('still deletes the caller’s own template', async () => {
    ReportLibraryService.getTemplateById.mockResolvedValue(ownTemplate());
    ReportLibraryService.deleteTemplate.mockResolvedValue({ deleted: 1 });

    const req = makeReq({ params: { templateId: 'TPL-MINE01' } });
    const res = makeRes();
    await controller.deleteTemplate(req, res);

    expect(statusOf(res)).toContain(200);
    expect(ReportLibraryService.deleteTemplate).toHaveBeenCalledWith('TPL-MINE01');
  });
});

// ===========================================================================
// Categories — an AUTHORISATION fix, deliberately not a scoping one
// ===========================================================================

describe('#918 categories are a global taxonomy: writes are platform-only', () => {
  it('reads stay open to an ordinary company role', async () => {
    // Asserted explicitly so a later "finish the sweep" change does not scope
    // categories per-company and quietly break the shared taxonomy.
    ReportLibraryService.getCategories.mockResolvedValue([
      { categoryId: 'CAT-FIN', slug: 'financial', name: 'Financial Reports' },
    ]);

    const req = makeReq({ user: { userId: 'u', companyId: CALLER_COMPANY, role: 'employee' } });
    const res = makeRes();
    await controller.getCategories(req, res);

    expect(statusOf(res)).toContain(200);
    expect(bodyText(res)).toContain('Financial Reports');
  });

  it('refuses createCategory from a founder', async () => {
    // Pre-fix, every role including `client` and `investor` could mutate the
    // shared taxonomy every tenant's report UI is built from.
    const req = makeReq({ body: { name: 'Mine', slug: 'mine' } });
    const res = makeRes();
    await controller.createCategory(req, res);

    expect(statusOf(res)).toContain(403);
    expect(ReportLibraryService.createCategory).not.toHaveBeenCalled();
  });

  it('refuses updateCategory from a founder', async () => {
    const req = makeReq({ params: { categoryId: 'CAT-FIN' }, body: { name: 'x' } });
    const res = makeRes();
    await controller.updateCategory(req, res);

    expect(statusOf(res)).toContain(403);
    expect(ReportLibraryService.updateCategory).not.toHaveBeenCalled();
  });

  it('refuses deleteCategory from a founder', async () => {
    // Worst of the three: deleting 'financial' breaks the taxonomy for every
    // tenant at once, and the default set would silently reappear on the next
    // initializeDefaultCategories run with fresh ids, orphaning templates.
    const req = makeReq({ params: { categoryId: 'CAT-FIN' } });
    const res = makeRes();
    await controller.deleteCategory(req, res);

    expect(statusOf(res)).toContain(403);
    expect(ReportLibraryService.deleteCategory).not.toHaveBeenCalled();
  });

  it('refuses category writes from investor/employee/client too', async () => {
    for (const role of ['investor', 'employee', 'client', 'accountant', 'manager']) {
      jest.clearAllMocks();
      const req = makeReq({
        body: { name: 'X', slug: 'x' },
        user: { userId: 'u', companyId: CALLER_COMPANY, role },
      });
      const res = makeRes();
      await controller.createCategory(req, res);
      expect(statusOf(res)).toContain(403);
      expect(ReportLibraryService.createCategory).not.toHaveBeenCalled();
    }
  });

  it('allows a super_admin to manage categories', async () => {
    ReportLibraryService.createCategory.mockResolvedValue({ categoryId: 'CAT-NEW' });

    const req = makeReq({
      body: { name: 'New', slug: 'new' },
      user: { userId: 'u', companyId: 'ainative-studio', role: 'super_admin' },
    });
    const res = makeRes();
    await controller.createCategory(req, res);

    expect(statusOf(res)).toContain(201);
    expect(ReportLibraryService.createCategory).toHaveBeenCalled();
  });
});

// ===========================================================================
// Shares — the exfiltration primitive
// ===========================================================================

describe('#918 shareReport — exfiltration primitive', () => {
  it("refuses to share another company's report", async () => {
    // Not merely a read leak. This made the PLATFORM email the victim's
    // report to an attacker-chosen address, with `sharedBy` honestly
    // recording the attacker as the sharer.
    ReportLibraryService.findReportForScope.mockResolvedValue({
      reportId: 'RPT-VICTIM',
      companyId: VICTIM_COMPANY,
    });

    const req = makeReq({
      params: { reportId: 'RPT-VICTIM' },
      body: { recipients: ['attacker@evil.com'] },
    });
    const res = makeRes();
    await controller.shareReport(req, res);

    expect(statusOf(res)).toContain(404);
    expect(statusOf(res)).not.toContain(201);
    expect(ReportLibraryService.shareReport).not.toHaveBeenCalled();
  });

  it('still shares the caller’s own report', async () => {
    ReportLibraryService.findReportForScope.mockResolvedValue({
      reportId: 'RPT-MINE',
      companyId: CALLER_COMPANY,
    });
    ReportLibraryService.shareReport.mockResolvedValue({ shareId: 'SHR-1' });

    const req = makeReq({
      params: { reportId: 'RPT-MINE' },
      body: { recipients: ['colleague@acme.com'] },
    });
    const res = makeRes();
    await controller.shareReport(req, res);

    expect(statusOf(res)).toContain(201);
    expect(ReportLibraryService.shareReport).toHaveBeenCalled();
  });

  it('refuses sharing a report that does not exist', async () => {
    ReportLibraryService.findReportForScope.mockResolvedValue(null);

    const req = makeReq({
      params: { reportId: 'RPT-NOPE' },
      body: { recipients: ['a@b.com'] },
    });
    const res = makeRes();
    await controller.shareReport(req, res);

    expect(statusOf(res)).toContain(404);
    expect(ReportLibraryService.shareReport).not.toHaveBeenCalled();
  });

  it('refuses sharing an untenanted report to a non-platform caller (#970)', async () => {
    // Unlike templates, a REPORT with no owner is missing data, not a shared
    // default — GeneratedReport has always carried companyId. So the #970
    // deny rule applies here, the opposite of the template case above.
    ReportLibraryService.findReportForScope.mockResolvedValue({ reportId: 'RPT-ORPHAN' });

    const req = makeReq({
      params: { reportId: 'RPT-ORPHAN' },
      body: { recipients: ['a@b.com'] },
    });
    const res = makeRes();
    await controller.shareReport(req, res);

    expect(statusOf(res)).toContain(404);
    expect(ReportLibraryService.shareReport).not.toHaveBeenCalled();
  });
});

describe('#918 getShares / revokeShare / validateShareAccess', () => {
  it("refuses to list shares on another company's report", async () => {
    ReportLibraryService.findReportForScope.mockResolvedValue({
      reportId: 'RPT-VICTIM',
      companyId: VICTIM_COMPANY,
    });

    const req = makeReq({ params: { reportId: 'RPT-VICTIM' } });
    const res = makeRes();
    await controller.getShares(req, res);

    expect(statusOf(res)).toContain(404);
    expect(ReportLibraryService.getShares).not.toHaveBeenCalled();
  });

  it('still lists shares on the caller’s own report', async () => {
    ReportLibraryService.findReportForScope.mockResolvedValue({
      reportId: 'RPT-MINE',
      companyId: CALLER_COMPANY,
    });
    ReportLibraryService.getShares.mockResolvedValue([{ shareId: 'SHR-1' }]);

    const req = makeReq({ params: { reportId: 'RPT-MINE' } });
    const res = makeRes();
    await controller.getShares(req, res);

    expect(statusOf(res)).toContain(200);
    expect(bodyText(res)).toContain('SHR-1');
  });

  it("refuses to revoke another company's share", async () => {
    // Revocation is a denial-of-service on the victim: it silently cuts off
    // recipients the victim deliberately granted access to.
    ReportLibraryService.getShareById.mockResolvedValue({
      shareId: 'SHR-VICTIM',
      reportId: 'RPT-VICTIM',
    });
    ReportLibraryService.findReportForScope.mockResolvedValue({
      reportId: 'RPT-VICTIM',
      companyId: VICTIM_COMPANY,
    });

    const req = makeReq({ params: { shareId: 'SHR-VICTIM' } });
    const res = makeRes();
    await controller.revokeShare(req, res);

    expect(statusOf(res)).toContain(404);
    expect(ReportLibraryService.revokeShare).not.toHaveBeenCalled();
  });

  it('still revokes the caller’s own share', async () => {
    ReportLibraryService.getShareById.mockResolvedValue({
      shareId: 'SHR-MINE',
      reportId: 'RPT-MINE',
    });
    ReportLibraryService.findReportForScope.mockResolvedValue({
      reportId: 'RPT-MINE',
      companyId: CALLER_COMPANY,
    });
    ReportLibraryService.revokeShare.mockResolvedValue({ status: 'revoked' });

    const req = makeReq({ params: { shareId: 'SHR-MINE' } });
    const res = makeRes();
    await controller.revokeShare(req, res);

    expect(statusOf(res)).toContain(200);
    expect(ReportLibraryService.revokeShare).toHaveBeenCalledWith('SHR-MINE');
  });

  it('refuses validateShareAccess on another company’s share', async () => {
    // The enumeration primitive #918 flagged: probing arbitrary
    // shareId+email pairs told the caller which combinations are real.
    ReportLibraryService.getShareById.mockResolvedValue({
      shareId: 'SHR-VICTIM',
      reportId: 'RPT-VICTIM',
    });
    ReportLibraryService.findReportForScope.mockResolvedValue({
      reportId: 'RPT-VICTIM',
      companyId: VICTIM_COMPANY,
    });

    const req = makeReq({
      params: { shareId: 'SHR-VICTIM' },
      query: { email: 'guess@victim.com' },
    });
    const res = makeRes();
    await controller.validateShareAccess(req, res);

    expect(statusOf(res)).toContain(404);
    expect(ReportLibraryService.validateShareAccess).not.toHaveBeenCalled();
    // A 200 {valid:false} would be just as bad as {valid:true} here: the
    // distinction between "not yours" and "wrong email" is the oracle.
    expect(bodyText(res)).not.toContain('"valid"');
  });

  it('still validates the caller’s own share', async () => {
    ReportLibraryService.getShareById.mockResolvedValue({
      shareId: 'SHR-MINE',
      reportId: 'RPT-MINE',
    });
    ReportLibraryService.findReportForScope.mockResolvedValue({
      reportId: 'RPT-MINE',
      companyId: CALLER_COMPANY,
    });
    ReportLibraryService.validateShareAccess.mockResolvedValue(true);

    const req = makeReq({
      params: { shareId: 'SHR-MINE' },
      query: { email: 'ok@acme.com' },
    });
    const res = makeRes();
    await controller.validateShareAccess(req, res);

    expect(statusOf(res)).toContain(200);
    expect(res.json.mock.calls[0][0]).toEqual(
      expect.objectContaining({ valid: true })
    );
  });

  it('still requires an email before doing any lookup', async () => {
    const req = makeReq({ params: { shareId: 'SHR-MINE' }, query: {} });
    const res = makeRes();
    await controller.validateShareAccess(req, res);

    expect(statusOf(res)).toContain(400);
  });
});

// ===========================================================================
// The route gate that made all of this reachable
// ===========================================================================

describe('#918 the route role gates are no longer all-roles', () => {
  it('category mutation routes no longer admit every role', () => {
    // The controller-level guards above are the real fix; this asserts the
    // gate that made it reachable was tightened too, so a future handler
    // added to this router does not inherit an all-roles list.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '../../routes/v1/reportLibraryRoutes.js'),
      'utf8'
    );

    const mutationLines = src
      .split('\n')
      .filter((l) => /router\.(post|put|delete)\(/.test(l));

    expect(mutationLines.length).toBeGreaterThan(0);
    for (const line of mutationLines) {
      // No mutation route should hand write access to these three.
      expect(line).not.toMatch(/'client'/);
      expect(line).not.toMatch(/'investor'/);
    }
  });
});
