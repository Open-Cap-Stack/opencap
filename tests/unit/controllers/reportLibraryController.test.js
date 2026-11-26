/**
 * Report Library Controller Unit Tests
 * Issue #199: Add Report Library Categorization
 *
 * ISSUE #918 — WHY THESE FIXTURES CHANGED
 *
 * The controller now decides tenancy before acting. 18 cases here broke on
 * that, and every one was genuinely stale rather than a regression, for one of
 * three reasons:
 *
 * 1. `mockReq.user` was `{ userId: 'user-123' }` — no `companyId` and no
 *    `role` at all. A caller with no company cannot own anything, so these
 *    cases were implicitly asserting that an identity-less caller may read and
 *    mutate the whole library. The fixture now describes a real caller
 *    (`founder` at `company-456`), which is what a request actually carries
 *    after authenticateToken.
 *
 * 2. Category WRITES are now platform-only. Categories are a global taxonomy
 *    (fixed slugs in DEFAULT_CATEGORIES, deduped on slug with no tenant term),
 *    so the #918 fix for them is authorisation rather than scoping: a founder
 *    must not be able to rename or delete a taxonomy every other tenant's
 *    report UI is built from. Those cases now use a `super_admin` caller,
 *    since they test the create/update/delete plumbing and not the
 *    authorisation rule — which has dedicated coverage in
 *    tests/security/reportLibraryOwnership.test.js.
 *
 * 3. The by-id handlers now resolve the record for an ownership check before
 *    acting, and these cases stubbed only the mutating call
 *    (`updateTemplate`/`deleteTemplate`/`revokeShare`/...). The pre-check saw
 *    `undefined` and denied before reaching the behaviour under test, so they
 *    now stub the lookup too (`getTemplateById`, `findReportForScope`,
 *    `getShareById`).
 *
 * None of the 18 indicated the fix broke a legitimate path: `getCategories`,
 * `getTemplates`, `getTemplateById`, `createTemplate` and every
 * error-propagation case still pass untouched.
 */
process.env.SKIP_DB_SETUP = 'true';

const reportLibraryController = require('../../../controllers/reportLibraryController');
const ReportLibraryService = require('../../../services/reportLibraryService');

jest.mock('../../../services/reportLibraryService');

/** Issue #918: the company the mock caller belongs to. */
const TEST_COMPANY = 'company-456';

describe('ReportLibraryController', () => {
  let mockReq;
  let mockRes;

  /**
   * Issue #918: a report the mock caller legitimately owns. Returned by the
   * `findReportForScope` pre-check that now guards the share endpoints.
   */
  const ownedReport = (over = {}) => ({
    reportId: 'RPT-001',
    companyId: TEST_COMPANY,
    ...over
  });

  /** Issue #918: a template the mock caller legitimately owns. */
  const ownedTemplate = (over = {}) => ({
    templateId: 'TPL-001',
    ownerCompany: TEST_COMPANY,
    ...over
  });

  /** Issue #918: a platform caller, for the global-taxonomy category writes. */
  const platformUser = {
    userId: 'user-123',
    companyId: 'ainative-studio',
    role: 'super_admin'
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockReq = {
      params: {},
      query: {},
      body: {},
      // Issue #918: a real authenticated caller. `founder` is privileged but
      // COMPANY-scoped post-#1007, which is the case that matters.
      user: { userId: 'user-123', companyId: TEST_COMPANY, role: 'founder' }
    };
    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };
  });

  describe('Category Endpoints', () => {
    describe('getCategories', () => {
      it('should return all categories with 200 status', async () => {
        const categories = [{ categoryId: 'CAT-001', name: 'Financial' }];
        ReportLibraryService.getCategories.mockResolvedValue(categories);

        await reportLibraryController.getCategories(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          data: categories,
          count: 1
        });
      });

      it('should filter by status when provided', async () => {
        mockReq.query.status = 'active';
        ReportLibraryService.getCategories.mockResolvedValue([]);

        await reportLibraryController.getCategories(mockReq, mockRes);

        expect(ReportLibraryService.getCategories).toHaveBeenCalledWith({ status: 'active' });
      });

      it('should return 500 on service error', async () => {
        ReportLibraryService.getCategories.mockRejectedValue(new Error('Database error'));

        await reportLibraryController.getCategories(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(500);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: false,
          error: 'Database error'
        });
      });
    });

    describe('createCategory', () => {
      // Issue #918: categories are a GLOBAL taxonomy, so mutating them is now
      // platform-only — a founder must not be able to rename or delete a
      // taxonomy every other tenant's report UI is built from. These cases
      // exercise the create plumbing, not the authorisation rule (which is
      // covered in tests/security/reportLibraryOwnership.test.js), so they
      // run as a platform caller.
      beforeEach(() => { mockReq.user = { ...platformUser }; });

      it('should create category with 201 status', async () => {
        const newCategory = { categoryId: 'CAT-001', name: 'Tax', slug: 'tax' };
        mockReq.body = { name: 'Tax', slug: 'tax' };
        ReportLibraryService.createCategory.mockResolvedValue(newCategory);

        await reportLibraryController.createCategory(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(201);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          data: newCategory,
          message: 'Category created successfully'
        });
      });

      it('should return 400 for missing required fields', async () => {
        ReportLibraryService.createCategory.mockRejectedValue(new Error('Missing required fields'));

        await reportLibraryController.createCategory(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
      });

      it('should return 400 for duplicate slug', async () => {
        ReportLibraryService.createCategory.mockRejectedValue(new Error('Category with this slug already exists'));

        await reportLibraryController.createCategory(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
      });
    });

    describe('updateCategory', () => {
      // Issue #918: categories are a GLOBAL taxonomy, so mutating them is now
      // platform-only — a founder must not be able to rename or delete a
      // taxonomy every other tenant's report UI is built from. These cases
      // exercise the update plumbing, not the authorisation rule (which is
      // covered in tests/security/reportLibraryOwnership.test.js), so they
      // run as a platform caller.
      beforeEach(() => { mockReq.user = { ...platformUser }; });

      it('should update category with 200 status', async () => {
        mockReq.params.categoryId = 'CAT-001';
        mockReq.body = { name: 'Updated Name' };
        const updated = { categoryId: 'CAT-001', name: 'Updated Name' };
        ReportLibraryService.updateCategory.mockResolvedValue(updated);

        await reportLibraryController.updateCategory(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          data: updated,
          message: 'Category updated successfully'
        });
      });

      it('should return 404 when category not found', async () => {
        mockReq.params.categoryId = 'nonexistent';
        ReportLibraryService.updateCategory.mockRejectedValue(new Error('Category not found'));

        await reportLibraryController.updateCategory(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(404);
      });
    });

    describe('deleteCategory', () => {
      // Issue #918: categories are a GLOBAL taxonomy, so mutating them is now
      // platform-only — a founder must not be able to rename or delete a
      // taxonomy every other tenant's report UI is built from. These cases
      // exercise the delete plumbing, not the authorisation rule (which is
      // covered in tests/security/reportLibraryOwnership.test.js), so they
      // run as a platform caller.
      beforeEach(() => { mockReq.user = { ...platformUser }; });

      it('should delete category with 200 status', async () => {
        mockReq.params.categoryId = 'CAT-001';
        ReportLibraryService.deleteCategory.mockResolvedValue({ categoryId: 'CAT-001' });

        await reportLibraryController.deleteCategory(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          message: 'Category deleted successfully'
        });
      });

      it('should return 404 when category not found', async () => {
        mockReq.params.categoryId = 'nonexistent';
        ReportLibraryService.deleteCategory.mockRejectedValue(new Error('Category not found'));

        await reportLibraryController.deleteCategory(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(404);
      });

      it('should return 400 when category has templates', async () => {
        mockReq.params.categoryId = 'CAT-001';
        ReportLibraryService.deleteCategory.mockRejectedValue(new Error('Cannot delete category with associated templates'));

        await reportLibraryController.deleteCategory(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
      });
    });
  });

  describe('Template Endpoints', () => {
    describe('getTemplates', () => {
      it('should return all templates with 200 status', async () => {
        const templates = [{ templateId: 'TPL-001', name: 'Balance Sheet' }];
        ReportLibraryService.getTemplates.mockResolvedValue(templates);

        await reportLibraryController.getTemplates(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          data: templates,
          count: 1
        });
      });

      it('should filter by categoryId when provided', async () => {
        mockReq.query.categoryId = 'CAT-001';
        ReportLibraryService.getTemplates.mockResolvedValue([]);

        await reportLibraryController.getTemplates(mockReq, mockRes);

        expect(ReportLibraryService.getTemplates).toHaveBeenCalledWith(
          { categoryId: 'CAT-001' },
          expect.any(Object)
        );
      });

      it('should handle pagination parameters', async () => {
        mockReq.query.page = '2';
        mockReq.query.limit = '10';
        ReportLibraryService.getTemplates.mockResolvedValue([]);

        await reportLibraryController.getTemplates(mockReq, mockRes);

        expect(ReportLibraryService.getTemplates).toHaveBeenCalledWith(
          {},
          { page: 2, limit: 10 }
        );
      });
    });

    describe('createTemplate', () => {
      it('should create template with 201 status', async () => {
        const newTemplate = { templateId: 'TPL-001', name: 'Balance Sheet' };
        mockReq.body = { name: 'Balance Sheet', categoryId: 'CAT-001' };
        ReportLibraryService.createTemplate.mockResolvedValue(newTemplate);

        await reportLibraryController.createTemplate(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(201);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          data: newTemplate,
          message: 'Template created successfully'
        });
      });

      it('should return 404 when category not found', async () => {
        mockReq.body = { name: 'Test', categoryId: 'nonexistent' };
        ReportLibraryService.createTemplate.mockRejectedValue(new Error('Category not found'));

        await reportLibraryController.createTemplate(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(404);
      });

      it('should return 400 for invalid field definitions', async () => {
        ReportLibraryService.createTemplate.mockRejectedValue(new Error('Invalid field definition'));

        await reportLibraryController.createTemplate(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
      });
    });

    describe('getTemplateById', () => {
      it('should return template with 200 status', async () => {
        mockReq.params.templateId = 'TPL-001';
        const template = { templateId: 'TPL-001', name: 'Balance Sheet' };
        ReportLibraryService.getTemplateById.mockResolvedValue(template);

        await reportLibraryController.getTemplateById(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          data: template
        });
      });

      it('should return 404 when template not found', async () => {
        mockReq.params.templateId = 'nonexistent';
        ReportLibraryService.getTemplateById.mockResolvedValue(null);

        await reportLibraryController.getTemplateById(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(404);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: false,
          error: 'Template not found'
        });
      });
    });

    describe('updateTemplate', () => {
      it('should update template with 200 status', async () => {
        mockReq.params.templateId = 'TPL-001';
        mockReq.body = { name: 'Updated Name' };
        const updated = { templateId: 'TPL-001', name: 'Updated Name' };
        // Issue #918: the template is now resolved and ownership-checked
        // before the write, so this case must present one the caller owns.
        ReportLibraryService.getTemplateById.mockResolvedValue(ownedTemplate());
        ReportLibraryService.updateTemplate.mockResolvedValue(updated);

        await reportLibraryController.updateTemplate(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          data: updated,
          message: 'Template updated successfully'
        });
      });

      it('should return 404 when template not found', async () => {
        mockReq.params.templateId = 'nonexistent';
        ReportLibraryService.updateTemplate.mockRejectedValue(new Error('Template not found'));

        await reportLibraryController.updateTemplate(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(404);
      });
    });

    describe('deleteTemplate', () => {
      it('should delete template with 200 status', async () => {
        mockReq.params.templateId = 'TPL-001';
        // Issue #918: ownership-checked before the (irreversible) delete.
        ReportLibraryService.getTemplateById.mockResolvedValue(ownedTemplate());
        ReportLibraryService.deleteTemplate.mockResolvedValue({ templateId: 'TPL-001' });

        await reportLibraryController.deleteTemplate(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          message: 'Template deleted successfully'
        });
      });

      it('should return 404 when template not found', async () => {
        mockReq.params.templateId = 'nonexistent';
        ReportLibraryService.deleteTemplate.mockRejectedValue(new Error('Template not found'));

        await reportLibraryController.deleteTemplate(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(404);
      });
    });
  });

  describe('Library Endpoint', () => {
    describe('getLibrary', () => {
      it('should return library with 200 status', async () => {
        // Issue #918: the template carries an owner now — an unowned row is
        // treated as a shared system template, which is a different code
        // path with its own coverage in the security suite.
        const library = {
          categories: [{ categoryId: 'CAT-001' }],
          reports: [ownedTemplate({ categoryId: 'CAT-001' })],
          totalCount: 1
        };
        ReportLibraryService.getLibrary.mockResolvedValue(library);

        await reportLibraryController.getLibrary(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        // Issue #918: no longer an echo of the service payload. The reports
        // array is filtered to what the caller may see, and `reportCount` is
        // DERIVED from it — returning the service's pre-filter rollup would
        // show "3 reports" above a list of one and disclose how many
        // templates other tenants hold.
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          data: {
            categories: [{ categoryId: 'CAT-001', reportCount: 1 }],
            reports: library.reports,
            totalCount: 1
          }
        });
      });

      it('should pass search filter to service', async () => {
        mockReq.query.search = 'balance';
        ReportLibraryService.getLibrary.mockResolvedValue({ categories: [], reports: [], totalCount: 0 });

        await reportLibraryController.getLibrary(mockReq, mockRes);

        expect(ReportLibraryService.getLibrary).toHaveBeenCalledWith({ search: 'balance' });
      });

      it('should pass categoryId filter to service', async () => {
        mockReq.query.categoryId = 'CAT-001';
        ReportLibraryService.getLibrary.mockResolvedValue({ categories: [], reports: [], totalCount: 0 });

        await reportLibraryController.getLibrary(mockReq, mockRes);

        expect(ReportLibraryService.getLibrary).toHaveBeenCalledWith({ categoryId: 'CAT-001' });
      });
    });
  });

  describe('Share Endpoints', () => {
    describe('shareReport', () => {
      // Issue #918: the report behind :reportId is now resolved and
      // ownership-checked before any share is created or listed — pre-fix this
      // confirmed only that SOME row had that id, which made shareReport an
      // exfiltration primitive (the platform emailing another tenant's report
      // to attacker-supplied recipients).
      beforeEach(() => {
        ReportLibraryService.findReportForScope.mockResolvedValue(ownedReport());
      });

      it('should share report with 201 status', async () => {
        mockReq.params.reportId = 'RPT-001';
        mockReq.body = { recipients: ['user@test.com'] };
        const share = { shareId: 'SHR-001', reportId: 'RPT-001' };
        ReportLibraryService.shareReport.mockResolvedValue(share);

        await reportLibraryController.shareReport(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(201);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          data: share,
          message: 'Report shared successfully'
        });
      });

      it('should include sharedBy from user context', async () => {
        mockReq.params.reportId = 'RPT-001';
        mockReq.body = { recipients: ['user@test.com'] };
        // Issue #918: this case deliberately re-set `user` to prove sharedBy
        // comes from the token, but dropped companyId doing so — and a caller
        // with no company cannot own the report being shared. Keeps the point
        // of the case while being a caller who legitimately owns RPT-001.
        mockReq.user = { userId: 'user-123', companyId: TEST_COMPANY, role: 'founder' };
        ReportLibraryService.shareReport.mockResolvedValue({});

        await reportLibraryController.shareReport(mockReq, mockRes);

        expect(ReportLibraryService.shareReport).toHaveBeenCalledWith(
          'RPT-001',
          expect.objectContaining({ sharedBy: 'user-123' })
        );
      });

      it('should return 404 when report not found', async () => {
        mockReq.params.reportId = 'nonexistent';
        mockReq.body = { recipients: ['user@test.com'] };
        ReportLibraryService.shareReport.mockRejectedValue(new Error('Report not found'));

        await reportLibraryController.shareReport(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(404);
      });

      it('should return 400 for invalid email', async () => {
        mockReq.params.reportId = 'RPT-001';
        mockReq.body = { recipients: ['invalid-email'] };
        ReportLibraryService.shareReport.mockRejectedValue(new Error('Invalid email format'));

        await reportLibraryController.shareReport(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
      });
    });

    describe('getShares', () => {
      // Issue #918: the report behind :reportId is now resolved and
      // ownership-checked before any share is created or listed — pre-fix this
      // confirmed only that SOME row had that id, which made shareReport an
      // exfiltration primitive (the platform emailing another tenant's report
      // to attacker-supplied recipients).
      beforeEach(() => {
        ReportLibraryService.findReportForScope.mockResolvedValue(ownedReport());
      });

      it('should return shares with 200 status', async () => {
        mockReq.params.reportId = 'RPT-001';
        const shares = [{ shareId: 'SHR-001' }];
        ReportLibraryService.getShares.mockResolvedValue(shares);

        await reportLibraryController.getShares(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          data: shares,
          count: 1
        });
      });
    });

    describe('revokeShare', () => {
      // Issue #918: a share row carries no tenancy of its own, so ownership is
      // decided via the REPORT it points at. Both the share lookup and the
      // report resolution are therefore stubbed.
      beforeEach(() => {
        ReportLibraryService.getShareById.mockResolvedValue({
          shareId: 'SHR-001',
          reportId: 'RPT-001'
        });
        ReportLibraryService.findReportForScope.mockResolvedValue(ownedReport());
      });

      it('should revoke share with 200 status', async () => {
        mockReq.params.shareId = 'SHR-001';
        ReportLibraryService.revokeShare.mockResolvedValue({ shareId: 'SHR-001', status: 'revoked' });

        await reportLibraryController.revokeShare(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          message: 'Share revoked successfully'
        });
      });

      it('should return 404 when share not found', async () => {
        mockReq.params.shareId = 'nonexistent';
        ReportLibraryService.revokeShare.mockRejectedValue(new Error('Share not found'));

        await reportLibraryController.revokeShare(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(404);
      });
    });

    describe('validateShareAccess', () => {
      // Issue #918: a share row carries no tenancy of its own, so ownership is
      // decided via the REPORT it points at. Both the share lookup and the
      // report resolution are therefore stubbed.
      beforeEach(() => {
        ReportLibraryService.getShareById.mockResolvedValue({
          shareId: 'SHR-001',
          reportId: 'RPT-001'
        });
        ReportLibraryService.findReportForScope.mockResolvedValue(ownedReport());
      });

      it('should return valid: true for valid access', async () => {
        mockReq.params.shareId = 'SHR-001';
        mockReq.query.email = 'user@test.com';
        ReportLibraryService.validateShareAccess.mockResolvedValue(true);

        await reportLibraryController.validateShareAccess(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          valid: true
        });
      });

      it('should return valid: false for invalid access', async () => {
        mockReq.params.shareId = 'SHR-001';
        mockReq.query.email = 'other@test.com';
        ReportLibraryService.validateShareAccess.mockResolvedValue(false);

        await reportLibraryController.validateShareAccess(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(200);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: true,
          valid: false
        });
      });

      it('should return 400 when email not provided', async () => {
        mockReq.params.shareId = 'SHR-001';
        mockReq.query = {};

        await reportLibraryController.validateShareAccess(mockReq, mockRes);

        expect(mockRes.status).toHaveBeenCalledWith(400);
        expect(mockRes.json).toHaveBeenCalledWith({
          success: false,
          error: 'Email is required'
        });
      });
    });
  });
});
