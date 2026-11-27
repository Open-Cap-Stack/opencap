/**
 * Integration Controller ZeroDB Migration Tests
 * Issue #20 - Batch 3 Controllers
 *
 * ISSUE #1994 — WHAT THIS SUITE DOES AND DOES NOT PROVE.
 *
 * Repointed from `databaseAdapter` to `models/integrationModel`, because the
 * controller now writes through the model. #1994 was that it wrote through
 * `databaseAdapter.create('IntegrationModule', ...)`, which resolved to a
 * singular `integration_module` table nothing reads, bypassing the model's
 * validation, uniqueness pre-check and `_type` stamp.
 *
 * Every case below hands the create method a pre-made error via
 * `mockRejectedValue` and asserts the controller's catch branches FORMAT it
 * correctly. That is a real property and worth keeping — but note what it is
 * not: it supplies the very condition it checks for, so it cannot tell a
 * reachable guard from an unreachable one. Two of these cases passed
 * throughout #1994 while `POST {}` answered 201 in production, because nothing
 * here ever asserted that ordinary input produces the error being formatted.
 *
 * That question — does a body with no IntegrationID actually get a 400 —
 * belongs to tests/security/integrationModuleWritePath.test.js, which drives
 * the controller with plain input and stubs only the transport. Keep the two
 * suites distinct: this one is about error RENDERING, that one about behaviour.
 */

const integrationModel = require('../../../models/integrationModel');

// Mock the MODEL the controller now uses (#1994), not the adapter it bypassed.
jest.mock('../../../models/integrationModel', () => ({
  create: jest.fn(),
  findByIntegrationId: jest.fn(),
  findByToolName: jest.fn(),
  updateByIntegrationId: jest.fn(),
  deleteByIntegrationId: jest.fn(),
}));

// Import controller after mocking
const { createIntegrationModule } = require('../../../controllers/integrationController');

describe('Integration Controller - ZeroDB Migration', () => {
  let req;
  let res;
  let next;

  beforeEach(() => {
    jest.clearAllMocks();
    req = {
      body: {},
      params: {},
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    next = jest.fn();
  });

  describe('createIntegrationModule', () => {
    it('should create an integration module successfully', async () => {
      const integrationData = {
        IntegrationID: 'INT001',
        ToolName: 'Slack',
        Description: 'Slack integration for notifications',
        Link: 'https://slack.com/integration',
      };
      req.body = integrationData;

      const mockCreatedModule = {
        _id: 'integration123',
        ...integrationData,
      };

      integrationModel.create.mockResolvedValue(mockCreatedModule);

      await createIntegrationModule(req, res, next);

      // #1994: ONE argument, not two. The adapter form took a model NAME first
      // (`create('IntegrationModule', data)`) and that name is exactly what
      // resolved to the orphan table. The model is already bound to the right
      // table, so it takes the data alone.
      expect(integrationModel.create).toHaveBeenCalledWith(integrationData);
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(mockCreatedModule);
    });

    it('should return 400 for validation error - missing IntegrationID', async () => {
      req.body = {
        ToolName: 'Slack',
        Description: 'Test',
        Link: 'https://slack.com',
      };

      const validationError = new Error('Validation failed');
      validationError.name = 'ValidationError';
      validationError.errors = {
        IntegrationID: { path: 'IntegrationID' },
      };

      integrationModel.create.mockRejectedValue(validationError);

      await createIntegrationModule(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('IntegrationID'),
        })
      );
    });

    it('should return 400 for duplicate IntegrationID', async () => {
      req.body = {
        IntegrationID: 'INT001',
        ToolName: 'Slack',
        Description: 'Test',
        Link: 'https://slack.com',
      };

      const duplicateError = new Error('Duplicate key');
      duplicateError.code = 11000;

      integrationModel.create.mockRejectedValue(duplicateError);

      await createIntegrationModule(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ message: 'IntegrationID must be unique.' });
    });

    it('should call next() for other errors', async () => {
      req.body = {
        IntegrationID: 'INT001',
        ToolName: 'Slack',
        Description: 'Test',
        Link: 'https://slack.com',
      };

      const serverError = new Error('Database connection failed');

      integrationModel.create.mockRejectedValue(serverError);

      await createIntegrationModule(req, res, next);

      expect(next).toHaveBeenCalledWith(serverError);
    });

    it('should handle multiple validation errors', async () => {
      req.body = {};

      const validationError = new Error('Validation failed');
      validationError.name = 'ValidationError';
      validationError.errors = {
        IntegrationID: { path: 'IntegrationID' },
        ToolName: { path: 'ToolName' },
      };

      integrationModel.create.mockRejectedValue(validationError);

      await createIntegrationModule(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      const responseBody = res.json.mock.calls[0][0];
      expect(responseBody.message).toContain('IntegrationID');
      expect(responseBody.message).toContain('ToolName');
    });
  });
});
