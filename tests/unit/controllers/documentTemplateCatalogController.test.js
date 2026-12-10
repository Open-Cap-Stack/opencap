/**
 * Document Template Catalog Controller — unit tests
 * Issue #2275: expose the document-template library over the API.
 *
 * The service is mocked so the controller's own behaviour is isolated:
 * response envelopes, the 404 branch, and the 500 error branch (which the
 * route/integration suite, backed by the real pure-data service, cannot
 * trigger).
 */

process.env.NODE_ENV = 'test';

jest.mock('../../../services/documentTemplateCatalogService');

const service = require('../../../services/documentTemplateCatalogService');
const controller = require('../../../controllers/documentTemplateCatalogController');

const mockRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

describe('documentTemplateCatalogController', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('listTemplates', () => {
    it('200s with { success, data, count } and passes the category through', () => {
      service.listTemplates.mockReturnValue([{ id: 'a' }, { id: 'b' }]);
      const req = { query: { category: 'equity' } };
      const res = mockRes();

      controller.listTemplates(req, res);

      expect(service.listTemplates).toHaveBeenCalledWith({ category: 'equity' });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ success: true, data: [{ id: 'a' }, { id: 'b' }], count: 2 });
    });

    it('500s when the service throws', () => {
      service.listTemplates.mockImplementation(() => { throw new Error('boom'); });
      const res = mockRes();

      controller.listTemplates({ query: {} }, res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ success: false, error: 'boom' });
    });
  });

  describe('listCategories', () => {
    it('200s with the categories', () => {
      service.listCategories.mockReturnValue([{ category: 'Equity', categorySlug: 'equity' }]);
      const res = mockRes();

      controller.listCategories({}, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: [{ category: 'Equity', categorySlug: 'equity' }],
        count: 1,
      });
    });

    it('500s when the service throws', () => {
      service.listCategories.mockImplementation(() => { throw new Error('nope'); });
      const res = mockRes();

      controller.listCategories({}, res);

      expect(res.status).toHaveBeenCalledWith(500);
    });
  });

  describe('getTemplateById', () => {
    it('200s with the template when found', () => {
      service.getTemplateById.mockReturnValue({ id: 'rspa', body: 'x' });
      const req = { params: { id: 'rspa' } };
      const res = mockRes();

      controller.getTemplateById(req, res);

      expect(service.getTemplateById).toHaveBeenCalledWith('rspa');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ success: true, data: { id: 'rspa', body: 'x' } });
    });

    it('404s when the service returns null', () => {
      service.getTemplateById.mockReturnValue(null);
      const req = { params: { id: 'ghost' } };
      const res = mockRes();

      controller.getTemplateById(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        success: false,
        error: 'Document template not found: ghost',
      });
    });

    it('500s when the service throws', () => {
      service.getTemplateById.mockImplementation(() => { throw new Error('err'); });
      const res = mockRes();

      controller.getTemplateById({ params: { id: 'x' } }, res);

      expect(res.status).toHaveBeenCalledWith(500);
    });
  });
});
