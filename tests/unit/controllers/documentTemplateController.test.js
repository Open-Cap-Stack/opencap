/**
 * DocumentTemplate Controller Unit Tests
 * Issue #193: Implement Document Template System
 *
 * ISSUE #1075 — WHY THESE FIXTURES CHANGED
 *
 * The six by-ID handlers now resolve the template and check tenancy before
 * acting, createTemplate pins companyId from the JWT, and
 * getCategories/searchTemplates no longer trust req.query.companyId. 11 cases
 * broke on that, and all 11 were genuinely stale rather than regressions:
 *
 * 1. `mockReq.user` was `{ _id }` — no `companyId` and no `role`. A caller
 *    with no company cannot own anything, so those cases were implicitly
 *    asserting that an identity-less caller may read, render, clone and
 *    hard-delete any template on the platform. The fixture now describes a
 *    real caller (`founder` at TEST_COMPANY), which is what a request carries
 *    after authenticateToken.
 *
 * 2. The by-ID cases stubbed only the acting call
 *    (`updateTemplate`/`deleteTemplate`/`generateDocument`/...), not the new
 *    pre-check lookup, so the guard saw `undefined` and 404'd before reaching
 *    the behaviour under test. They now stub `getTemplateById` too.
 *
 * 3. `createTemplate` and the companyId-bearing cases used a RANDOM ObjectId
 *    as the company. The controller now pins the caller's own company, so the
 *    assertion had to become TEST_COMPANY — which is exactly the point of the
 *    fix: a client-declared company is ignored.
 *
 * Every error-propagation case, `getTemplates`, and the no-companyId
 * `getCategories` branch pass untouched — the control showing the change is
 * narrow.
 */
process.env.SKIP_DB_SETUP = 'true';

/** Issue #1075: the company the mock caller belongs to. */
const TEST_COMPANY = 'company-under-test';

// Generate a 24-char hex string to simulate ObjectId
function generateObjectId() {
  const hex = '0123456789abcdef';
  let id = '';
  for (let i = 0; i < 24; i++) id += hex[Math.floor(Math.random() * 16)];
  return id;
}

// Mock the service
jest.mock('../../../services/documentTemplateService', () => ({
  createTemplate: jest.fn(),
  getTemplates: jest.fn(),
  getTemplateById: jest.fn(),
  updateTemplate: jest.fn(),
  deleteTemplate: jest.fn(),
  generateDocument: jest.fn(),
  getCategories: jest.fn(),
  getCategoriesWithCounts: jest.fn(),
  previewTemplate: jest.fn(),
  cloneTemplate: jest.fn(),
  searchTemplates: jest.fn()
}));

describe('DocumentTemplateController', () => {
  let documentTemplateController;
  let documentTemplateService;
  let mockReq;
  let mockRes;

  beforeAll(() => {
    documentTemplateController = require('../../../controllers/documentTemplateController');
    documentTemplateService = require('../../../services/documentTemplateService');
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockReq = {
      body: {},
      params: {},
      query: {},
      // Issue #1075: a real authenticated caller. `founder` is privileged but
      // COMPANY-scoped post-#1007, which is the case that matters here.
      user: { _id: generateObjectId(), companyId: TEST_COMPANY, role: 'founder' }
    };
    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis()
    };
  });

  describe('createTemplate', () => {
    it('should create a new template and return 201', async () => {
      // Issue #1075: the company now comes from the JWT, not the body. Using
      // the caller's own company keeps this case about the create plumbing;
      // that a CLIENT-SUPPLIED company is ignored has its own coverage in
      // tests/security/documentTemplateOwnership.test.js.
      const templateData = {
        companyId: TEST_COMPANY,
        name: 'Stock Option Agreement',
        category: 'Legal',
        content: 'Agreement between {{companyName}} and {{employeeName}}.'
      };

      const createdTemplate = {
        _id: generateObjectId(),
        templateId: 'TMPL-ABC123',
        ...templateData,
        isActive: true,
        version: 1
      };

      mockReq.body = templateData;
      documentTemplateService.createTemplate.mockResolvedValue(createdTemplate);

      await documentTemplateController.createTemplate(mockReq, mockRes);

      expect(documentTemplateService.createTemplate).toHaveBeenCalledWith(
        expect.objectContaining({
          ...templateData,
          createdBy: mockReq.user._id
        })
      );
      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(mockRes.json).toHaveBeenCalledWith(createdTemplate);
    });

    it('should return 400 if required fields are missing', async () => {
      mockReq.body = { name: 'Incomplete Template' };

      documentTemplateService.createTemplate.mockRejectedValue(new Error('companyId is required'));

      await documentTemplateController.createTemplate(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({
        error: expect.any(String)
      }));
    });
  });

  describe('getTemplates', () => {
    it('should return templates list with 200', async () => {
      const companyId = generateObjectId();
      const templates = [
        { _id: '1', name: 'Template 1' },
        { _id: '2', name: 'Template 2' }
      ];

      // Issue #988: a query-supplied companyId no longer reaches the service.
      // The caller must actually belong to the company whose templates it
      // asks for, so give the authenticated user that company — which is what
      // a real request behind authenticateToken looks like.
      mockReq.query = { companyId };
      mockReq.user = { ...mockReq.user, companyId };
      documentTemplateService.getTemplates.mockResolvedValue({
        templates,
        count: 2,
        skip: 0,
        limit: 50
      });

      await documentTemplateController.getTemplates(mockReq, mockRes);

      expect(documentTemplateService.getTemplates).toHaveBeenCalledWith(
        expect.objectContaining({ companyId })
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({
        templates,
        count: 2
      }));
    });

    it('should pass filter parameters to service', async () => {
      // Issue #1030: a query companyId no longer reaches the service, and a
      // caller with no company of its own is refused rather than reading every
      // tenant's templates. Give the caller the company it asks about.
      const scopedCompany = generateObjectId();
      mockReq.user = { ...mockReq.user, companyId: scopedCompany };
      mockReq.query = {
        companyId: scopedCompany,
        category: 'Legal',
        isActive: 'true',
        skip: '10',
        limit: '20'
      };

      documentTemplateService.getTemplates.mockResolvedValue({
        templates: [],
        count: 0
      });

      await documentTemplateController.getTemplates(mockReq, mockRes);

      expect(documentTemplateService.getTemplates).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'Legal',
          isActive: true,
          skip: 10,
          limit: 20
        })
      );
    });

    it('should handle service errors with 500', async () => {
      // Issue #1030: the caller needs a company, or the refusal fires before
      // the service is reached and this never exercises the 500 path.
      const errCompany = generateObjectId();
      mockReq.user = { ...mockReq.user, companyId: errCompany };
      mockReq.query = { companyId: errCompany };
      documentTemplateService.getTemplates.mockRejectedValue(new Error('Database error'));

      await documentTemplateController.getTemplates(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(500);
    });
  });

  describe('getTemplateById', () => {
    it('should return a template with 200', async () => {
      const templateId = generateObjectId();
      // Issue #1075: `companyId` is REQUIRED here — without it the row has no
      // resolvable tenancy and #970 correctly DENIES it rather than treating
      // it as public, so a fixture that omits it tests the deny path by
      // accident. DocumentTemplate always has a company in practice:
      // documentTemplateService.createTemplate throws without one.
      const template = {
        _id: templateId,
        name: 'Test Template',
        companyId: TEST_COMPANY
      };

      mockReq.params.id = templateId;
      documentTemplateService.getTemplateById.mockResolvedValue(template);

      await documentTemplateController.getTemplateById(mockReq, mockRes);

      expect(documentTemplateService.getTemplateById).toHaveBeenCalledWith(templateId);
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(template);
    });

    it('should return 404 if template not found', async () => {
      mockReq.params.id = 'nonexistent';
      documentTemplateService.getTemplateById.mockResolvedValue(null);

      await documentTemplateController.getTemplateById(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringMatching(/not found/i)
      }));
    });
  });

  describe('updateTemplate', () => {
    // Issue #1075: the template is now resolved and tenancy-checked before
    // this handler acts, so each case must present one the caller owns. These
    // cases previously stubbed only the acting call, so the new pre-check saw
    // `undefined` and 404'd before reaching the behaviour under test.
    beforeEach(() => {
      documentTemplateService.getTemplateById.mockResolvedValue({
        templateId: 'TMPL-OWNED',
        companyId: TEST_COMPANY
      });
    });

    it('should update a template and return 200', async () => {
      const templateId = generateObjectId();
      const updateData = {
        name: 'Updated Template Name',
        content: 'Updated content'
      };

      const updatedTemplate = {
        _id: templateId,
        ...updateData,
        version: 2
      };

      mockReq.params.id = templateId;
      mockReq.body = updateData;
      documentTemplateService.updateTemplate.mockResolvedValue(updatedTemplate);

      await documentTemplateController.updateTemplate(mockReq, mockRes);

      expect(documentTemplateService.updateTemplate).toHaveBeenCalledWith(
        templateId,
        expect.objectContaining({
          ...updateData,
          updatedBy: mockReq.user._id
        })
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(updatedTemplate);
    });

    it('should return 404 if template not found', async () => {
      mockReq.params.id = 'nonexistent';
      mockReq.body = { name: 'New Name' };
      documentTemplateService.updateTemplate.mockRejectedValue(new Error('Template not found'));

      await documentTemplateController.updateTemplate(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
    });
  });

  describe('deleteTemplate', () => {
    // Issue #1075: the template is now resolved and tenancy-checked before
    // this handler acts, so each case must present one the caller owns. These
    // cases previously stubbed only the acting call, so the new pre-check saw
    // `undefined` and 404'd before reaching the behaviour under test.
    beforeEach(() => {
      documentTemplateService.getTemplateById.mockResolvedValue({
        templateId: 'TMPL-OWNED',
        companyId: TEST_COMPANY
      });
    });

    it('should soft delete a template and return 200', async () => {
      const templateId = generateObjectId();

      mockReq.params.id = templateId;
      documentTemplateService.deleteTemplate.mockResolvedValue({
        _id: templateId,
        isActive: false
      });

      await documentTemplateController.deleteTemplate(mockReq, mockRes);

      expect(documentTemplateService.deleteTemplate).toHaveBeenCalledWith(templateId, { hard: false });
      expect(mockRes.status).toHaveBeenCalledWith(200);
    });

    it('should hard delete when query param is set', async () => {
      const templateId = generateObjectId();

      mockReq.params.id = templateId;
      mockReq.query.hard = 'true';
      documentTemplateService.deleteTemplate.mockResolvedValue({
        deleted: true
      });

      await documentTemplateController.deleteTemplate(mockReq, mockRes);

      expect(documentTemplateService.deleteTemplate).toHaveBeenCalledWith(templateId, { hard: true });
    });

    it('should return 404 if template not found', async () => {
      mockReq.params.id = 'nonexistent';
      documentTemplateService.deleteTemplate.mockRejectedValue(new Error('Template not found'));

      await documentTemplateController.deleteTemplate(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
    });
  });

  describe('generateDocument', () => {
    // Issue #1075: the template is now resolved and tenancy-checked before
    // this handler acts, so each case must present one the caller owns. These
    // cases previously stubbed only the acting call, so the new pre-check saw
    // `undefined` and 404'd before reaching the behaviour under test.
    beforeEach(() => {
      documentTemplateService.getTemplateById.mockResolvedValue({
        templateId: 'TMPL-OWNED',
        companyId: TEST_COMPANY
      });
    });

    it('should generate a document from template with 200', async () => {
      const templateId = generateObjectId();
      const variables = {
        companyName: 'ACME Corp',
        employeeName: 'John Doe'
      };

      const generatedDoc = {
        content: 'Agreement between ACME Corp and John Doe.',
        htmlContent: '<p>Agreement between ACME Corp and John Doe.</p>'
      };

      mockReq.params.id = templateId;
      mockReq.body = { variables };
      documentTemplateService.generateDocument.mockResolvedValue(generatedDoc);

      await documentTemplateController.generateDocument(mockReq, mockRes);

      expect(documentTemplateService.generateDocument).toHaveBeenCalledWith(templateId, variables);
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(generatedDoc);
    });

    it('should return 404 if template not found', async () => {
      mockReq.params.id = 'nonexistent';
      mockReq.body = { variables: {} };
      documentTemplateService.generateDocument.mockRejectedValue(new Error('Template not found'));

      await documentTemplateController.generateDocument(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
    });

    it('should return 400 if required variables are missing', async () => {
      mockReq.params.id = generateObjectId();
      mockReq.body = { variables: {} };
      documentTemplateService.generateDocument.mockRejectedValue(
        new Error('Missing required variables: companyName')
      );

      await documentTemplateController.generateDocument(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
    });
  });

  describe('getCategories', () => {
    it('should return all categories with 200', async () => {
      const categories = ['Legal', 'Financial', 'HR', 'Corporate', 'Compliance', 'Investment', 'General'];

      documentTemplateService.getCategories.mockResolvedValue(categories);

      // Issue #1075: the company now comes from the JWT rather than
      // req.query, so an authenticated caller ALWAYS resolves to one and
      // takes the with-counts branch. The static-list branch is reached only
      // when no company resolves at all, which is now the case this exercises.
      mockReq.user = { ...mockReq.user, companyId: null, role: 'super_admin' };

      await documentTemplateController.getCategories(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith({ categories });
    });

    it('should return categories with counts when companyId provided', async () => {
      // Issue #1075: a query-supplied companyId no longer reaches the
      // service — that was the #988 pattern this file still carried in
      // getCategories. The caller must actually belong to the company whose
      // category counts it asks for, so give the authenticated user that
      // company, which is what a real request behind authenticateToken looks
      // like. The refusal of a MISMATCHED company is covered in
      // tests/security/documentTemplateOwnership.test.js.
      const companyId = generateObjectId();
      mockReq.query.companyId = companyId;
      mockReq.user = { ...mockReq.user, companyId };

      const categoriesWithCounts = [
        { category: 'Legal', count: 5 },
        { category: 'Financial', count: 3 }
      ];

      documentTemplateService.getCategoriesWithCounts.mockResolvedValue(categoriesWithCounts);

      await documentTemplateController.getCategories(mockReq, mockRes);

      expect(documentTemplateService.getCategoriesWithCounts).toHaveBeenCalledWith(companyId);
      expect(mockRes.status).toHaveBeenCalledWith(200);
    });
  });

  describe('previewTemplate', () => {
    // Issue #1075: the template is now resolved and tenancy-checked before
    // this handler acts, so each case must present one the caller owns. These
    // cases previously stubbed only the acting call, so the new pre-check saw
    // `undefined` and 404'd before reaching the behaviour under test.
    beforeEach(() => {
      documentTemplateService.getTemplateById.mockResolvedValue({
        templateId: 'TMPL-OWNED',
        companyId: TEST_COMPANY
      });
    });

    it('should return preview with 200', async () => {
      const templateId = generateObjectId();
      const preview = {
        content: 'Amount: $10,000'
      };

      mockReq.params.id = templateId;
      documentTemplateService.previewTemplate.mockResolvedValue(preview);

      await documentTemplateController.previewTemplate(mockReq, mockRes);

      expect(documentTemplateService.previewTemplate).toHaveBeenCalledWith(templateId);
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(preview);
    });

    it('should return 404 if template not found', async () => {
      mockReq.params.id = 'nonexistent';
      documentTemplateService.previewTemplate.mockRejectedValue(new Error('Template not found'));

      await documentTemplateController.previewTemplate(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
    });
  });

  describe('cloneTemplate', () => {
    // Issue #1075: the template is now resolved and tenancy-checked before
    // this handler acts, so each case must present one the caller owns. These
    // cases previously stubbed only the acting call, so the new pre-check saw
    // `undefined` and 404'd before reaching the behaviour under test.
    beforeEach(() => {
      documentTemplateService.getTemplateById.mockResolvedValue({
        templateId: 'TMPL-OWNED',
        companyId: TEST_COMPANY
      });
    });

    it('should clone a template and return 201', async () => {
      const sourceTemplateId = generateObjectId();
      const clonedTemplate = {
        _id: generateObjectId(),
        name: 'Copy of Original Template',
        version: 1
      };

      mockReq.params.id = sourceTemplateId;
      mockReq.body = { name: 'Copy of Original Template' };
      documentTemplateService.cloneTemplate.mockResolvedValue(clonedTemplate);

      await documentTemplateController.cloneTemplate(mockReq, mockRes);

      expect(documentTemplateService.cloneTemplate).toHaveBeenCalledWith(
        sourceTemplateId,
        expect.objectContaining({
          name: 'Copy of Original Template',
          createdBy: mockReq.user._id
        })
      );
      expect(mockRes.status).toHaveBeenCalledWith(201);
      expect(mockRes.json).toHaveBeenCalledWith(clonedTemplate);
    });
  });

  describe('searchTemplates', () => {
    it('should search templates and return 200', async () => {
      const companyId = generateObjectId();
      const searchResults = {
        templates: [{ _id: '1', name: 'Stock Option Agreement' }],
        count: 1,
        searchTerm: 'stock'
      };

      // Issue #1075: same as getCategories above — a query companyId no
      // longer reaches the service, so the caller must actually belong to the
      // company it searches.
      mockReq.query = { companyId, q: 'stock' };
      mockReq.user = { ...mockReq.user, companyId };
      documentTemplateService.searchTemplates.mockResolvedValue(searchResults);

      await documentTemplateController.searchTemplates(mockReq, mockRes);

      expect(documentTemplateService.searchTemplates).toHaveBeenCalledWith(
        companyId,
        'stock',
        expect.any(Object)
      );
      expect(mockRes.status).toHaveBeenCalledWith(200);
      expect(mockRes.json).toHaveBeenCalledWith(searchResults);
    });

    it('should return 400 if search term is missing', async () => {
      mockReq.query = { companyId: generateObjectId() };

      await documentTemplateController.searchTemplates(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockRes.json).toHaveBeenCalledWith(expect.objectContaining({
        error: expect.stringMatching(/search term/i)
      }));
    });
  });
});
