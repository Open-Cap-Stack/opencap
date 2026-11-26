/**
 * Email Template Controller Tests
 *
 * Tests for email template CRUD operations.
 */

const httpMocks = require('node-mocks-http');
const emailTemplateController = require('../../../controllers/emailTemplateController');
const zerodbService = require('../../../services/zerodbService');

jest.mock('../../../services/zerodbService', () => ({
  queryRows: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
  deleteRowById: jest.fn()
}));

describe('EmailTemplateController', () => {
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
    req.user = { companyId: 'company-001' };
  });

  // ---- listTemplates ----

  describe('listTemplates', () => {
    it('should return all templates for the company', async () => {
      const mockRows = [
        { row_id: 't1', row_data: { companyId: 'company-001', name: 'Welcome', subject: 'Hi', body: 'Hello' } },
        { row_id: 't2', row_data: { companyId: 'company-001', name: 'Invite', subject: 'Join', body: 'Please join' } }
      ];
      zerodbService.queryRows.mockResolvedValue({ data: mockRows });

      await emailTemplateController.listTemplates(req, res);

      expect(res.statusCode).toBe(200);
      const data = JSON.parse(res._getData());
      expect(data).toHaveLength(2);
      expect(data[0].name).toBe('Welcome');
      expect(data[1].name).toBe('Invite');
    });

    it('should return empty array when no templates exist', async () => {
      zerodbService.queryRows.mockResolvedValue({ data: [] });

      await emailTemplateController.listTemplates(req, res);

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual([]);
    });

    it('should return 400 when companyId is missing', async () => {
      req.user = {};

      await emailTemplateController.listTemplates(req, res);

      expect(res.statusCode).toBe(400);
    });

    it('should return 500 on database error', async () => {
      zerodbService.queryRows.mockRejectedValue(new Error('DB error'));

      await emailTemplateController.listTemplates(req, res);

      expect(res.statusCode).toBe(500);
    });
  });

  // ---- createTemplate ----

  describe('createTemplate', () => {
    it('should create a template successfully', async () => {
      req.body = { name: 'Welcome', subject: 'Welcome aboard', body: 'Hello there' };
      zerodbService.insertRow.mockResolvedValue({
        data: [{ row_id: 'new-1', row_data: { name: 'Welcome', subject: 'Welcome aboard', body: 'Hello there', companyId: 'company-001' } }]
      });

      await emailTemplateController.createTemplate(req, res);

      expect(res.statusCode).toBe(201);
      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'notifications',
        expect.objectContaining({
          companyId: 'company-001',
          name: 'Welcome',
          subject: 'Welcome aboard',
          body: 'Hello there',
          type: 'email_template'
        })
      );
    });

    it('should return 400 when name is missing', async () => {
      req.body = { subject: 'Sub', body: 'Body' };

      await emailTemplateController.createTemplate(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData()).error).toMatch(/name/i);
    });

    it('should return 400 when subject is missing', async () => {
      req.body = { name: 'Test', body: 'Body' };

      await emailTemplateController.createTemplate(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData()).error).toMatch(/subject/i);
    });

    it('should return 400 when body is missing', async () => {
      req.body = { name: 'Test', subject: 'Sub' };

      await emailTemplateController.createTemplate(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData()).error).toMatch(/body/i);
    });

    it('should return 400 when companyId is missing', async () => {
      req.user = {};
      req.body = { name: 'Test', subject: 'Sub', body: 'Body' };

      await emailTemplateController.createTemplate(req, res);

      expect(res.statusCode).toBe(400);
    });

    it('should return 500 on database error', async () => {
      req.body = { name: 'Test', subject: 'Sub', body: 'Body' };
      zerodbService.insertRow.mockRejectedValue(new Error('DB error'));

      await emailTemplateController.createTemplate(req, res);

      expect(res.statusCode).toBe(500);
    });
  });

  // ---- getTemplate ----

  describe('getTemplate', () => {
    it('should return a template by ID', async () => {
      req.params = { id: 't1' };
      zerodbService.queryRows.mockResolvedValue({
        data: [{ row_id: 't1', row_data: { companyId: 'company-001', name: 'Welcome' } }]
      });

      await emailTemplateController.getTemplate(req, res);

      expect(res.statusCode).toBe(200);
      const data = JSON.parse(res._getData());
      expect(data.template.name).toBe('Welcome');
    });

    it('should return 404 when template not found', async () => {
      req.params = { id: 'nonexistent' };
      zerodbService.queryRows.mockResolvedValue({ data: [] });

      await emailTemplateController.getTemplate(req, res);

      expect(res.statusCode).toBe(404);
    });

    it('should return 404 when template belongs to another company', async () => {
      req.params = { id: 't1' };
      zerodbService.queryRows.mockResolvedValue({ data: [] });

      await emailTemplateController.getTemplate(req, res);

      expect(res.statusCode).toBe(404);
    });
  });

  // ---- updateTemplate ----

  describe('updateTemplate', () => {
    it('should update a template successfully', async () => {
      req.params = { id: 't1' };
      req.body = { name: 'Updated', subject: 'New subject' };
      // Issue #1055: update/delete now resolve the template within the
      // caller's own company first, so the resolution read has to be stubbed.
      zerodbService.queryRows.mockResolvedValue({
        data: [{ row_id: 't1', row_data: { id: 't1', companyId: 'company-001', type: 'email_template', name: 'T1' } }]
      });
      zerodbService.updateRows.mockResolvedValue({});

      await emailTemplateController.updateTemplate(req, res);

      expect(res.statusCode).toBe(200);
      expect(zerodbService.updateRows).toHaveBeenCalledWith(
        'notifications',
        expect.objectContaining({
          // Issue #1055: the company is now part of the write filter. It used
          // to be read into a local and never referenced again.
          filter: { row_id: 't1', companyId: 'company-001' },
          update: expect.objectContaining({ name: 'Updated', subject: 'New subject' })
        })
      );
    });

    it('should return 404 when the template does not exist', async () => {
      // Issue #1055: this case used to be named "should return 200 even when
      // template does not exist (no pre-check)" and asserted exactly that —
      // the ABSENCE of the ownership check, written down as intended
      // behaviour. There was no pre-check, so the handler could not tell a
      // nonexistent template from another company's, and wrote blind either
      // way. The sibling getTemplate cases in this same file already asserted
      // 404 for both, so the correct rule was understood for reads and simply
      // missing on the write path.
      req.params = { id: 'nonexistent' };
      req.body = { name: 'Updated' };
      zerodbService.queryRows.mockResolvedValue({ data: [] });

      await emailTemplateController.updateTemplate(req, res);

      expect(res.statusCode).toBe(404);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('should return 404 when the template belongs to another company', async () => {
      // The case that actually mattered and had no test at all.
      req.params = { id: 't1' };
      req.body = { name: 'hijacked' };
      zerodbService.queryRows.mockResolvedValue({
        data: [{ row_id: 't1', row_data: { id: 't1', companyId: 'other-company', type: 'email_template' } }]
      });

      await emailTemplateController.updateTemplate(req, res);

      expect(res.statusCode).toBe(404);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('should return 500 on database error', async () => {
      req.params = { id: 't1' };
      req.body = { name: 'Updated' };
      // Issue #1055: update/delete now resolve the template within the
      // caller's own company first, so the resolution read has to be stubbed.
      zerodbService.queryRows.mockResolvedValue({
        data: [{ row_id: 't1', row_data: { id: 't1', companyId: 'company-001', type: 'email_template', name: 'T1' } }]
      });
      zerodbService.updateRows.mockRejectedValue(new Error('DB error'));

      await emailTemplateController.updateTemplate(req, res);

      expect(res.statusCode).toBe(500);
    });
  });

  // ---- deleteTemplate ----

  describe('deleteTemplate', () => {
    it('should delete a template successfully', async () => {
      req.params = { id: 't1' };
      // Stubbed explicitly rather than inherited: this file's beforeEach uses
      // clearAllMocks, which KEEPS implementations, so without this the test
      // passed only because an earlier test's queryRows stub was still live —
      // order-dependent, and it would have silently started failing the moment
      // the suite was reordered or run with -t.
      zerodbService.queryRows.mockResolvedValue({
        data: [{ row_id: 't1', row_data: { id: 't1', companyId: 'company-001', type: 'email_template' } }]
      });
      zerodbService.deleteRowById.mockResolvedValue({});

      await emailTemplateController.deleteTemplate(req, res);

      expect(res.statusCode).toBe(200);
      expect(zerodbService.deleteRowById).toHaveBeenCalledWith('notifications', 't1');
    });

    it('should return 404 when the template does not exist', async () => {
      // Issue #1055: same correction as updateTemplate above — this asserted a
      // 200 for a delete that never checked what it was deleting.
      req.params = { id: 'nonexistent' };
      zerodbService.queryRows.mockResolvedValue({ data: [] });

      await emailTemplateController.deleteTemplate(req, res);

      expect(res.statusCode).toBe(404);
      expect(zerodbService.deleteRowById).not.toHaveBeenCalled();
    });

    it('should return 404 when the template belongs to another company', async () => {
      req.params = { id: 't1' };
      zerodbService.queryRows.mockResolvedValue({
        data: [{ row_id: 't1', row_data: { id: 't1', companyId: 'other-company', type: 'email_template' } }]
      });

      await emailTemplateController.deleteTemplate(req, res);

      expect(res.statusCode).toBe(404);
      expect(zerodbService.deleteRowById).not.toHaveBeenCalled();
    });

    it('should return 500 on database error', async () => {
      req.params = { id: 't1' };
      // Issue #1055: update/delete now resolve the template within the
      // caller's own company first, so the resolution read has to be stubbed.
      zerodbService.queryRows.mockResolvedValue({
        data: [{ row_id: 't1', row_data: { id: 't1', companyId: 'company-001', type: 'email_template', name: 'T1' } }]
      });
      zerodbService.deleteRowById.mockRejectedValue(new Error('DB error'));

      await emailTemplateController.deleteTemplate(req, res);

      expect(res.statusCode).toBe(500);
    });
  });
});
