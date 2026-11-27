/**
 * DocumentTemplate Service Unit Tests
 * Issue #193: Implement Document Template System
 */
process.env.SKIP_DB_SETUP = 'true';

const generateObjectId = () => { const hex = '0123456789abcdef'; let id = ''; for(let i=0;i<24;i++) id += hex[Math.floor(Math.random()*16)]; return id; };

// Mock the database adapter
jest.mock('../../../services/databaseAdapter', () => ({
  create: jest.fn(),
  find: jest.fn(),
  findById: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn()
}));

describe('DocumentTemplateService', () => {
  let documentTemplateService;
  let databaseAdapter;

  beforeAll(() => {
    documentTemplateService = require('../../../services/documentTemplateService');
    databaseAdapter = require('../../../services/databaseAdapter');
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('createTemplate', () => {
    it('should create a new template', async () => {
      const templateData = {
        companyId: generateObjectId(),
        name: 'Stock Option Agreement',
        category: 'Legal',
        content: 'This agreement is between {{companyName}} and {{employeeName}}.',
        createdBy: generateObjectId()
      };

      const expectedResult = {
        _id: generateObjectId(),
        templateId: 'TMPL-ABC123',
        ...templateData,
        isActive: true,
        version: 1
      };

      databaseAdapter.create.mockResolvedValue(expectedResult);

      const result = await documentTemplateService.createTemplate(templateData);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'DocumentTemplate',
        expect.objectContaining({
          companyId: templateData.companyId,
          name: templateData.name,
          category: templateData.category,
          content: templateData.content
        })
      );
      expect(result).toEqual(expectedResult);
    });

    it('should auto-generate templateId if not provided', async () => {
      const templateData = {
        companyId: generateObjectId(),
        name: 'Test Template',
        category: 'General',
        content: 'Content here',
        createdBy: generateObjectId()
      };

      databaseAdapter.create.mockImplementation((model, data) => {
        return Promise.resolve({
          ...data,
          _id: generateObjectId(),
          templateId: data.templateId || 'TMPL-AUTO123'
        });
      });

      const result = await documentTemplateService.createTemplate(templateData);

      expect(result.templateId).toBeDefined();
      expect(result.templateId).toMatch(/^TMPL-/);
    });

    it('should throw error if required fields are missing', async () => {
      const incompleteData = {
        name: 'Test Template'
      };

      await expect(documentTemplateService.createTemplate(incompleteData))
        .rejects.toThrow();
    });
  });

  describe('getTemplates', () => {
    it('should return all templates for a company', async () => {
      const companyId = generateObjectId();
      const templates = [
        { _id: '1', name: 'Template 1', companyId },
        { _id: '2', name: 'Template 2', companyId }
      ];

      databaseAdapter.find.mockResolvedValue(templates);

      const result = await documentTemplateService.getTemplates({ companyId });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentTemplate',
        expect.objectContaining({ companyId }),
        expect.any(Object)
      );
      expect(result.templates).toEqual(templates);
    });

    it('should filter templates by category', async () => {
      const companyId = generateObjectId();
      const templates = [
        { _id: '1', name: 'Legal Template', companyId, category: 'Legal' }
      ];

      databaseAdapter.find.mockResolvedValue(templates);

      const result = await documentTemplateService.getTemplates({
        companyId,
        category: 'Legal'
      });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentTemplate',
        expect.objectContaining({ companyId, category: 'Legal' }),
        expect.any(Object)
      );
      expect(result.templates).toEqual(templates);
    });

    it('should support pagination', async () => {
      const companyId = generateObjectId();
      const templates = [
        { _id: '1', name: 'Template 1' }
      ];

      databaseAdapter.find.mockResolvedValue(templates);

      await documentTemplateService.getTemplates({
        companyId,
        skip: 10,
        limit: 5
      });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentTemplate',
        expect.any(Object),
        expect.objectContaining({ skip: 10, limit: 5 })
      );
    });

    it('should filter by tags', async () => {
      const companyId = generateObjectId();
      const templates = [
        { _id: '1', name: 'Template with tag', tags: ['equity'] }
      ];

      databaseAdapter.find.mockResolvedValue(templates);

      await documentTemplateService.getTemplates({
        companyId,
        tags: ['equity']
      });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentTemplate',
        expect.objectContaining({ tags: { $in: ['equity'] } }),
        expect.any(Object)
      );
    });

    it('should filter by isActive status', async () => {
      const companyId = generateObjectId();

      databaseAdapter.find.mockResolvedValue([]);

      await documentTemplateService.getTemplates({
        companyId,
        isActive: true
      });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentTemplate',
        expect.objectContaining({ isActive: true }),
        expect.any(Object)
      );
    });
  });

  describe('getTemplateById', () => {
    it('should return a template by ID', async () => {
      const templateId = generateObjectId();
      const template = {
        _id: templateId,
        name: 'Test Template',
        category: 'Legal'
      };

      databaseAdapter.findById.mockResolvedValue(template);

      const result = await documentTemplateService.getTemplateById(templateId);

      expect(databaseAdapter.findById).toHaveBeenCalledWith('DocumentTemplate', templateId);
      expect(result).toEqual(template);
    });

    it('should return null if template not found', async () => {
      databaseAdapter.findById.mockResolvedValue(null);

      const result = await documentTemplateService.getTemplateById('nonexistent');

      expect(result).toBeNull();
    });
  });

  describe('updateTemplate', () => {
    it('should update a template', async () => {
      const templateId = generateObjectId();
      const updateData = {
        name: 'Updated Template Name',
        content: 'Updated content',
        updatedBy: generateObjectId()
      };

      const updatedTemplate = {
        _id: templateId,
        ...updateData
      };

      databaseAdapter.findByIdAndUpdate.mockResolvedValue(updatedTemplate);

      const result = await documentTemplateService.updateTemplate(templateId, updateData);

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'DocumentTemplate',
        templateId,
        expect.objectContaining(updateData),
        { new: true }
      );
      expect(result).toEqual(updatedTemplate);
    });

    it('should increment version on update', async () => {
      const templateId = generateObjectId();
      const updateData = {
        content: 'New content'
      };

      databaseAdapter.findByIdAndUpdate.mockResolvedValue({
        _id: templateId,
        version: 2
      });

      await documentTemplateService.updateTemplate(templateId, updateData);

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'DocumentTemplate',
        templateId,
        expect.objectContaining({ $inc: { version: 1 } }),
        { new: true }
      );
    });

    it('should throw error if template not found', async () => {
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(null);

      await expect(documentTemplateService.updateTemplate('nonexistent', { name: 'New' }))
        .rejects.toThrow('Template not found');
    });
  });

  describe('deleteTemplate', () => {
    it('should soft delete a template by default', async () => {
      const templateId = generateObjectId();

      databaseAdapter.findByIdAndUpdate.mockResolvedValue({
        _id: templateId,
        isActive: false
      });

      const result = await documentTemplateService.deleteTemplate(templateId);

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'DocumentTemplate',
        templateId,
        { isActive: false },
        { new: true }
      );
      expect(result.isActive).toBe(false);
    });

    it('should hard delete a template when specified', async () => {
      const templateId = generateObjectId();

      databaseAdapter.findByIdAndDelete.mockResolvedValue({
        _id: templateId,
        deleted: true
      });

      const result = await documentTemplateService.deleteTemplate(templateId, { hard: true });

      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalledWith(
        'DocumentTemplate',
        templateId
      );
      expect(result).toBeDefined();
    });

    it('should throw error if template not found', async () => {
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(null);

      await expect(documentTemplateService.deleteTemplate('nonexistent'))
        .rejects.toThrow('Template not found');
    });
  });

  describe('generateDocument', () => {
    it('should generate a document from a template with variables', async () => {
      const templateId = generateObjectId();
      const template = {
        _id: templateId,
        name: 'Test Template',
        content: 'Hello {{name}}, your amount is {{amount}}.',
        htmlContent: '<p>Hello <b>{{name}}</b></p>',
        variables: [
          { name: 'name', required: true },
          { name: 'amount', required: true }
        ],
        generate: jest.fn().mockReturnValue({
          content: 'Hello John, your amount is $1000.',
          htmlContent: '<p>Hello <b>John</b></p>'
        }),
        validateVariables: jest.fn().mockReturnValue({ isValid: true, missingVariables: [] })
      };

      databaseAdapter.findById.mockResolvedValue(template);

      const result = await documentTemplateService.generateDocument(templateId, {
        name: 'John',
        amount: '$1000'
      });

      expect(result.content).toBe('Hello John, your amount is $1000.');
      expect(result.htmlContent).toBe('<p>Hello <b>John</b></p>');
    });

    it('should throw error if template not found', async () => {
      databaseAdapter.findById.mockResolvedValue(null);

      await expect(documentTemplateService.generateDocument('nonexistent', {}))
        .rejects.toThrow('Template not found');
    });

    it('should throw error if required variables are missing', async () => {
      const templateId = generateObjectId();
      const template = {
        _id: templateId,
        content: '{{requiredVar}}',
        variables: [{ name: 'requiredVar', required: true }],
        validateVariables: jest.fn().mockReturnValue({
          isValid: false,
          missingVariables: ['requiredVar']
        })
      };

      databaseAdapter.findById.mockResolvedValue(template);

      await expect(documentTemplateService.generateDocument(templateId, {}))
        .rejects.toThrow(/missing required variables/i);
    });
  });

  describe('getCategories', () => {
    it('should return all template categories', async () => {
      const result = await documentTemplateService.getCategories();

      expect(result).toContain('Legal');
      expect(result).toContain('Financial');
      expect(result).toContain('HR');
      expect(result).toContain('Corporate');
      expect(result).toContain('Compliance');
      expect(result).toContain('Investment');
      expect(result).toContain('General');
    });
  });

  describe('getCategoriesWithCounts', () => {
    it('should return categories with template counts', async () => {
      const companyId = generateObjectId();

      databaseAdapter.find.mockResolvedValue([
        { category: 'Legal' },
        { category: 'Legal' },
        { category: 'Financial' }
      ]);

      const result = await documentTemplateService.getCategoriesWithCounts(companyId);

      expect(result).toEqual(expect.arrayContaining([
        expect.objectContaining({ category: 'Legal', count: expect.any(Number) }),
        expect.objectContaining({ category: 'Financial', count: expect.any(Number) })
      ]));
    });
  });

  describe('previewTemplate', () => {
    it('should generate a preview with sample values', async () => {
      const templateId = generateObjectId();
      const template = {
        _id: templateId,
        content: 'Amount: {{amount}}',
        variables: [
          { name: 'amount', sampleValue: '$10,000' }
        ],
        preview: jest.fn().mockReturnValue({
          content: 'Amount: $10,000'
        })
      };

      databaseAdapter.findById.mockResolvedValue(template);

      const result = await documentTemplateService.previewTemplate(templateId);

      expect(result.content).toBe('Amount: $10,000');
    });

    it('should throw error if template not found', async () => {
      databaseAdapter.findById.mockResolvedValue(null);

      await expect(documentTemplateService.previewTemplate('nonexistent'))
        .rejects.toThrow('Template not found');
    });
  });

  describe('cloneTemplate', () => {
    it('should clone a template with a new name', async () => {
      const sourceTemplateId = generateObjectId();
      const sourceTemplate = {
        _id: sourceTemplateId,
        templateId: 'TMPL-SOURCE',
        companyId: generateObjectId(),
        name: 'Original Template',
        category: 'Legal',
        content: 'Original content',
        variables: [],
        tags: ['original']
      };

      const clonedTemplate = {
        _id: generateObjectId(),
        templateId: 'TMPL-CLONE123',
        name: 'Copy of Original Template',
        category: 'Legal',
        content: 'Original content',
        version: 1
      };

      databaseAdapter.findById.mockResolvedValue(sourceTemplate);
      databaseAdapter.create.mockResolvedValue(clonedTemplate);

      const result = await documentTemplateService.cloneTemplate(sourceTemplateId, {
        name: 'Copy of Original Template',
        createdBy: generateObjectId()
      });

      expect(databaseAdapter.create).toHaveBeenCalled();
      expect(result.version).toBe(1);
    });
  });

  describe('searchTemplates', () => {
    /**
     * Issue #2017: this block previously asserted the BROKEN SHAPE as the
     * contract —
     *
     *   expect(databaseAdapter.find).toHaveBeenCalledWith('DocumentTemplate',
     *     expect.objectContaining({ companyId,
     *       $or: expect.arrayContaining([
     *         expect.objectContaining({ name: expect.any(Object) })]) }), ...)
     *
     * It asserted that a `$or` was BUILT, never that it MATCHED, and the mocked
     * `databaseAdapter.find` returned its one fixture regardless of the filter.
     * So it passed green on a dead feature and would have kept passing while
     * the endpoint returned every active template in the company — note that
     * `expect.any(Object)` is satisfied by the `{}` that `JSON.stringify` makes
     * of a RegExp, which is precisely the defect.
     *
     * Worse, it would have FAILED a correct fix, demanding the `$or` back. That
     * is the #1873/#1945/#1979 shape: the test and the code share one wrong
     * assumption and agree with each other, so the suite confirms the bug
     * instead of catching it.
     *
     * Replaced with cases asserting which templates come BACK for a term. The
     * mock returns the company's rows and the service does the matching, so the
     * filter under test actually executes.
     */
    const TEMPLATES = [
      { templateId: 't1', name: 'Stock Option Agreement', description: 'Grant of options', tags: ['equity', 'grant'] },
      { templateId: 't2', name: 'Board Consent', description: 'Approves an option pool increase', tags: ['board'] },
      { templateId: 't3', name: 'NDA', description: 'Mutual confidentiality', tags: ['legal', 'OPTIONAL rider'] },
      { templateId: 't4', name: 'SAFE Note', description: 'Post-money SAFE', tags: ['fundraising'] }
    ];

    beforeEach(() => {
      databaseAdapter.find.mockResolvedValue(TEMPLATES);
    });

    it('matches on name', async () => {
      const result = await documentTemplateService.searchTemplates('COMP-1', 'stock option');
      expect(result.templates.map((t) => t.templateId)).toEqual(['t1']);
    });

    it('matches on description, not only name', async () => {
      // t2's name has nothing to do with options; its description does.
      const result = await documentTemplateService.searchTemplates('COMP-1', 'option pool');
      expect(result.templates.map((t) => t.templateId)).toEqual(['t2']);
    });

    it('matches on a tag inside the tags ARRAY', async () => {
      // `tags` is declared `type: 'array'`, so it must be matched per element.
      // The old `{ tags: searchRegex }` needed Mongo's implicit array
      // semantics, which ZeroDB does not have either.
      const result = await documentTemplateService.searchTemplates('COMP-1', 'fundraising');
      expect(result.templates.map((t) => t.templateId)).toEqual(['t4']);
    });

    it('is case-insensitive across all three fields', async () => {
      const byName = await documentTemplateService.searchTemplates('COMP-1', 'STOCK');
      const byDesc = await documentTemplateService.searchTemplates('COMP-1', 'MUTUAL');
      const byTag = await documentTemplateService.searchTemplates('COMP-1', 'optional');
      expect(byName.templates.map((t) => t.templateId)).toEqual(['t1']);
      expect(byDesc.templates.map((t) => t.templateId)).toEqual(['t3']);
      expect(byTag.templates.map((t) => t.templateId)).toEqual(['t3']);
    });

    it('returns every template whose any field matches, not just the first', async () => {
      // 'option' hits t1 (name), t2 (description) and t3 (tag) — the union the
      // `$or` was supposed to express and never did.
      const result = await documentTemplateService.searchTemplates('COMP-1', 'option');
      expect(result.templates.map((t) => t.templateId)).toEqual(['t1', 't2', 't3']);
    });

    it('returns NOTHING for a term that matches nothing', async () => {
      // The assertion the old test could not make. On the remote path this
      // previously returned all four, because `_rowMatchesFilterExactly` skips
      // an object-valued term so every row satisfied the `$or`.
      const result = await documentTemplateService.searchTemplates('COMP-1', 'zzz-no-such-template');
      expect(result.templates).toEqual([]);
      expect(result.count).toBe(0);
      expect(result.totalCount).toBe(0);
    });

    it('does not ask the store for $or or $regex, which it does not implement', async () => {
      await documentTemplateService.searchTemplates('COMP-1', 'option');

      const [, filter] = databaseAdapter.find.mock.calls[0];
      expect(filter.$or).toBeUndefined();
      expect(JSON.stringify(filter)).not.toContain('$regex');
      // Scope still goes to the store, where it belongs: the tenancy term was
      // never inside the `$or` and must not drift into JS.
      expect(filter).toEqual({ companyId: 'COMP-1', isActive: true });
    });

    it('treats a regex metacharacter as literal text, not as a pattern', async () => {
      // `new RegExp(userInput)` on a `?q=` value is a ReDoS surface and wrong
      // for a search box: a user typing `C++ Agreement` or `(draft)` would get
      // "Invalid regular expression" rather than a result. The old RegExp never
      // reached the store, so no caller could have depended on pattern
      // semantics.
      databaseAdapter.find.mockResolvedValue([
        { templateId: 'p1', name: 'C++ Coding Agreement', description: '', tags: [] },
        { templateId: 'p2', name: 'Plain Agreement', description: '', tags: [] }
      ]);

      const result = await documentTemplateService.searchTemplates('COMP-1', 'C++');
      expect(result.templates.map((t) => t.templateId)).toEqual(['p1']);
    });

    it('pages the MATCHED set, not the unfiltered one', async () => {
      // The trap in moving the filter to JS: `skip`/`limit` used to go to the
      // adapter, i.e. paging happened BEFORE matching. Leaving them there would
      // page an unfiltered set and hand back a page of the wrong templates
      // while looking like it worked.
      const page1 = await documentTemplateService.searchTemplates('COMP-1', 'option', { skip: 0, limit: 2 });
      const page2 = await documentTemplateService.searchTemplates('COMP-1', 'option', { skip: 2, limit: 2 });

      expect(page1.templates.map((t) => t.templateId)).toEqual(['t1', 't2']);
      expect(page2.templates.map((t) => t.templateId)).toEqual(['t3']);
      // The matched total is stable across pages, so a caller can page without
      // inferring it from a short page.
      expect(page1.totalCount).toBe(3);
      expect(page2.totalCount).toBe(3);

      // And paging is NOT delegated to the store, which would reintroduce it.
      const [, , opts] = databaseAdapter.find.mock.calls[0];
      expect(opts.limit).toBeUndefined();
      expect(opts.skip).toBeUndefined();
    });

    it('keeps count as this page size, the previous contract', async () => {
      const result = await documentTemplateService.searchTemplates('COMP-1', 'option', { skip: 0, limit: 2 });
      expect(result.count).toBe(2);
      expect(result.count).toBe(result.templates.length);
      expect(result.searchTerm).toBe('option');
    });

    it('matches a tags value stored as a bare string rather than an array', async () => {
      // #1189: the base model enforces no declared schema, so a row whose
      // `tags` is a string is storable. Matched rather than skipped.
      databaseAdapter.find.mockResolvedValue([
        { templateId: 's1', name: 'X', description: '', tags: 'fundraising' }
      ]);
      const result = await documentTemplateService.searchTemplates('COMP-1', 'fundraising');
      expect(result.templates.map((t) => t.templateId)).toEqual(['s1']);
    });

    it('survives a row with no searchable fields, and a null row', async () => {
      databaseAdapter.find.mockResolvedValue([{ templateId: 'e1' }, null]);
      const result = await documentTemplateService.searchTemplates('COMP-1', 'anything');
      expect(result.templates).toEqual([]);
    });

    it('returns nothing for a blank term rather than everything', async () => {
      // The controller already 400s on a missing `q`; this is the defensive
      // half, because "match every template" is the exact wrong answer #2017
      // is about.
      for (const term of ['', '   ', null, undefined]) {
        const result = await documentTemplateService.searchTemplates('COMP-1', term);
        expect(result.templates).toEqual([]);
      }
    });

    it('survives the store returning nothing', async () => {
      databaseAdapter.find.mockResolvedValue(null);
      const result = await documentTemplateService.searchTemplates('COMP-1', 'option');
      expect(result.templates).toEqual([]);
      expect(result.totalCount).toBe(0);
    });
  });
});
