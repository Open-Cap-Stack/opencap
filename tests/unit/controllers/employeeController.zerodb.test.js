/**
 * Employee Controller Tests
 *
 * Issue #20: Migrate remaining controllers to ZeroDB (Batch 2)
 */

const httpMocks = require('node-mocks-http');
const employeeController = require('../../../controllers/employeeController');
const databaseAdapter = require('../../../services/databaseAdapter');

// Generate a 24-char hex string to simulate ObjectId
function generateObjectId() {
  const hex = '0123456789abcdef';
  let id = '';
  for (let i = 0; i < 24; i++) id += hex[Math.floor(Math.random() * 16)];
  return id;
}

jest.mock('../../../services/databaseAdapter');

describe('EmployeeController', () => {
  let req, res;

  // Issue #1323: this file is the `.zerodb` sibling of
  // employeeController.test.js, and #1119 updated only that one when it added
  // company-ownership checks to employeeController. The fixtures here carried
  // no `req.user` at all, so `resolveTargetCompanyId` found no scope and the
  // by-ID handlers correctly refused — the tests were asserting the pre-#1119
  // contract against post-#1119 code.
  //
  // A scoped caller is what production always produces: every route in
  // employeeRoutes sits behind authenticateToken, so `req.user` with a
  // companyId is the only shape these handlers ever see. Record fixtures carry
  // the MATCHING companyId for the same reason — #970 denies a row whose
  // tenancy cannot be established, so an untenanted fixture is also a shape
  // production does not produce.
  const TEST_COMPANY = 'test-company';

  beforeEach(() => {
    jest.clearAllMocks();
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
    req.user = { userId: 'test-user', role: 'admin', companyId: TEST_COMPANY };
  });

  describe('createEmployee', () => {
    it('should create an employee successfully', async () => {
      req.body = {
        EmployeeID: 'EMP-001',
        Name: 'John Employee',
        Email: 'john@company.com'
      };

      databaseAdapter.findOne.mockResolvedValue(null);
      databaseAdapter.create.mockResolvedValue({
        _id: 'mongo_123', companyId: TEST_COMPANY, ...req.body
      });

      await employeeController.createEmployee(req, res);

      expect(res.statusCode).toBe(201);
    });

    it('should return 400 when EmployeeID is missing', async () => {
      req.body = { Name: 'John', Email: 'john@company.com' };

      await employeeController.createEmployee(req, res);

      expect(res.statusCode).toBe(400);
    });

    it('should return 400 for duplicate EmployeeID', async () => {
      req.body = { EmployeeID: 'EMP-001', Name: 'John', Email: 'john@company.com' };
      databaseAdapter.findOne.mockResolvedValue({
        EmployeeID: 'EMP-001', companyId: TEST_COMPANY
      });

      await employeeController.createEmployee(req, res);

      expect(res.statusCode).toBe(400);
    });
  });

  describe('getEmployees', () => {
    it('should return employees with pagination', async () => {
      req.query = { page: 1, limit: 10 };
      databaseAdapter.find.mockResolvedValue([{ _id: 'mongo_1', EmployeeID: 'EMP-001' }]);

      await employeeController.getEmployees(req, res);

      expect(res.statusCode).toBe(200);
    });
  });

  describe('getEmployeeById', () => {
    it('should return employee by ID', async () => {
      const validId = generateObjectId();
      req.params = { id: validId };
      databaseAdapter.findById.mockResolvedValue({
        _id: validId, EmployeeID: 'EMP-001', companyId: TEST_COMPANY
      });

      await employeeController.getEmployeeById(req, res);

      expect(res.statusCode).toBe(200);
    });

    it('should return 404 when employee not found', async () => {
      const validId = generateObjectId();
      req.params = { id: validId };
      databaseAdapter.findById.mockResolvedValue(null);

      await employeeController.getEmployeeById(req, res);

      expect(res.statusCode).toBe(404);
    });

    it('should return 400 for invalid ID format', async () => {
      req.params = { id: 'invalid-id' };

      await employeeController.getEmployeeById(req, res);

      expect(res.statusCode).toBe(400);
    });
  });

  describe('updateEmployee', () => {
    it('should update an employee successfully', async () => {
      const validId = generateObjectId();
      req.params = { id: validId };
      req.body = { Name: 'Updated Name' };
      // The ownership read (#1119), then the re-read findByIdAndUpdate now
      // performs to answer with the row rather than a count object (#1452).
      databaseAdapter.findById.mockResolvedValue({
        _id: validId, EmployeeID: 'EMP-001', companyId: TEST_COMPANY
      });
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({
        _id: validId, Name: 'Updated Name', companyId: TEST_COMPANY
      });

      await employeeController.updateEmployee(req, res);

      expect(res.statusCode).toBe(200);
    });

    it('should return 400 for empty update data', async () => {
      const validId = generateObjectId();
      req.params = { id: validId };
      req.body = {};

      await employeeController.updateEmployee(req, res);

      expect(res.statusCode).toBe(400);
    });
  });

  describe('deleteEmployee', () => {
    it('should delete an employee successfully', async () => {
      const validId = generateObjectId();
      req.params = { id: validId };
      // Issue #1323: the ownership read (#1065) stubbed EXPLICITLY. This case
      // happened to pass without it only because jest.clearAllMocks() does not
      // reset mockResolvedValue, so a prior test's findById stub leaked in —
      // a pass that depends on test ordering is not a pass.
      databaseAdapter.findById.mockResolvedValue({
        _id: validId, EmployeeID: 'EMP-001', companyId: TEST_COMPANY
      });
      databaseAdapter.findByIdAndDelete.mockResolvedValue({ _id: validId });

      await employeeController.deleteEmployee(req, res);

      expect(res.statusCode).toBe(200);
    });

    it('should return 404 when employee not found', async () => {
      const validId = generateObjectId();
      req.params = { id: validId };
      databaseAdapter.findByIdAndDelete.mockResolvedValue(null);

      await employeeController.deleteEmployee(req, res);

      expect(res.statusCode).toBe(404);
    });
  });
});
