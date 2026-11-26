/**
 * Employee Controller
 *
 * Issue #20: Migrate remaining controllers to ZeroDB (Batch 2)
 *
 * Handles CRUD operations for employees using DatabaseAdapter
 * for ZeroDB migration support
 */

const databaseAdapter = require('../services/databaseAdapter');
const { isValidObjectId } = require('../utils/inputSanitizer');

const {
  resolveTargetCompanyId,
  isCompanyScopeSatisfied,
  isPlatformRole,
} = require('../middleware/companyScope');

/**
 * Issue #1065: getEmployees was scoped previously; the four by-ID and create
 * handlers were left open. getEmployeeById returned the record outright, and
 * employee rows carry PII and compensation — a direct disclosure, not a
 * metadata leak.
 *
 * ON THE #1023 TABLE DRIFT, CHECKED BEFORE FIXING
 *
 * models/employeeModel.js declares createModel('employees') while the adapter
 * resolves 'Employee' -> 'employee'; employeeModel is in #1024's ledger. A
 * correct ownership check pointed at the wrong table is worse than none,
 * because it looks done — so this needed verifying, not assuming.
 *
 * It is safe here: nothing imports models/employeeModel.js, and this
 * controller is the ONLY module reaching 'Employee' through the adapter. Every
 * read and write it performs hits the same 'employee' table, so comparing a
 * row it read against a row it writes is meaningful. That is the opposite of
 * #1026's ShareClass, where six modules read one table while the mounted route
 * wrote another and a fix could not be verified.
 *
 * SELF-ACCESS IS NOT AFFECTED
 *
 * An employee reading their own record goes through
 * controllers/employeeSelfServiceController.js, a separate module. So a
 * company-only check here does not remove a legitimate self-access path —
 * which is the #1074/#1007 trap where a correct-looking narrowing broke real
 * users.
 *
 * 404 rather than 403 on a cross-company record, so employee ids cannot be
 * enumerated.
 *
 * @returns {Object|null} the employee, or null once a response has been sent
 */
const resolveOwnedEmployee = async (req, res, id) => {
  const employee = await databaseAdapter.findById('Employee', id);

  if (!employee) {
    res.status(404).json({ error: 'Not found', message: 'Employee not found' });
    return null;
  }

  if (!isCompanyScopeSatisfied(employee, req.user)) {
    res.status(404).json({ error: 'Not found', message: 'Employee not found' });
    return null;
  }

  return employee;
};
/**
 * Create a new employee
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.createEmployee = async (req, res) => {
  try {
    const { EmployeeID, Name, Email } = req.body;

    if (!EmployeeID || !Name || !Email) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Missing required fields: EmployeeID, Name, Email',
      });
    }

    // Issue #1065: this was `req.user?.companyId || req.body.companyId`, so a
    // scopeless caller's body value won — the #950 override shape on a create
    // path. resolveTargetCompanyId honours a client value for platform tiers
    // only and pins everyone else to their JWT company.
    const resolvedCompanyId = resolveTargetCompanyId(req);
    if (!resolvedCompanyId) {
      return res.status(403).json({
        error: 'Access denied',
        message: 'No company scope'
      });
    }
    req.body.companyId = resolvedCompanyId;

    // Check for existing employee with same EmployeeID (explicit duplicate check)
    const existingEmployee = await databaseAdapter.findOne('Employee', { EmployeeID });
    if (existingEmployee) {
      return res.status(400).json({
        error: 'Duplicate key error',
        message: 'Duplicate field: EmployeeID',
      });
    }

    // Check for existing employee with same Email (explicit duplicate check)
    const existingEmail = await databaseAdapter.findOne('Employee', { Email });
    if (existingEmail) {
      return res.status(400).json({
        error: 'Duplicate key error',
        message: 'Duplicate field: Email',
      });
    }

    const employee = await databaseAdapter.create('Employee', req.body);
    res.status(201).json(employee);
  } catch (error) {
    res.status(400).json({
      error: error.code === 11000 ? 'Duplicate key error' : 'Internal server error',
      message: error.code === 11000
        ? `Duplicate field: ${Object.keys(error.keyPattern)[0]}`
        : error.message,
    });
  }
};



/**
 * Get all employees with pagination
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getEmployees = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.max(parseInt(req.query.limit) || 10, 1);
    const skip = (page - 1) * limit;

    const query = {};
    // A falsy companyId must mean "return nothing" — leaving it off the query
    // produced an unconstrained read across every company (see #834).
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) return res.status(200).json([]);
    query.companyId = companyId;

    const employees = await databaseAdapter.find('Employee', query, { skip, limit });

    res.status(200).json(employees);
  } catch (error) {
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
};

/**
 * Get employee by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getEmployeeById = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Invalid employee ID format'
      });
    }

    // Issue #1065: resolved by id alone and returned PII/compensation outright.
    const employee = await resolveOwnedEmployee(req, res, req.params.id);
    if (!employee) return undefined;

    res.status(200).json(employee);
  } catch (error) {
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
};

/**
 * Update employee by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.updateEmployee = async (req, res) => {
  try {
    // Check for valid ID
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Invalid employee ID format',
      });
    }

    // Check for non-empty update payload
    if (!req.body || Object.keys(req.body).length === 0) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'No data provided for update',
      });
    }

    // Manual validation for nested fields (e.g., EquityOverview, VestingSchedule)
    if (req.body.EquityOverview) {
      const { TotalEquity } = req.body.EquityOverview;

      if (TotalEquity !== undefined && typeof TotalEquity !== 'number') {
        return res.status(400).json({
          error: 'Validation error',
          message: 'TotalEquity must be a number',
        });
      }

      if (TotalEquity === undefined) {
        return res.status(400).json({
          error: 'Validation error',
          message: 'TotalEquity is required in EquityOverview',
        });
      }
    }

    // Perform update using DatabaseAdapter
    // Issue #1065: resolve AND authorize before mutating. This validated the
    // payload thoroughly and never checked who owned the record.
    if (!(await resolveOwnedEmployee(req, res, req.params.id))) return undefined;

    // Reassigning tenancy through an update body would defeat the read-side
    // check entirely, so only platform roles may change it.
    if (!isPlatformRole(req.user?.role)) {
      delete req.body.companyId;
    }

    const updatedEmployee = await databaseAdapter.findByIdAndUpdate(
      'Employee',
      req.params.id,
      req.body,
      { new: true, runValidators: true }
    );

    if (!updatedEmployee) {
      return res.status(404).json({
        error: 'Not found',
        message: 'Employee not found',
      });
    }

    res.status(200).json(updatedEmployee);
  } catch (error) {
    // Handle duplicate key errors
    if (error.code === 11000) {
      return res.status(400).json({
        error: 'Duplicate key error',
        message: `An employee with this ${Object.keys(error.keyPattern)[0]} already exists`,
      });
    }

    // Handle other unexpected errors
    res.status(500).json({
      error: 'Internal server error',
      message: error.message,
    });
  }
};




/**
 * Delete employee by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.deleteEmployee = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({
        error: 'Validation error',
        message: 'Invalid employee ID format'
      });
    }

    // Issue #1065: this called findByIdAndDelete FIRST and only then checked
    // whether the row existed, so the record was already gone before anything
    // could refuse — the #985 shape. Resolve and authorize, then delete.
    if (!(await resolveOwnedEmployee(req, res, req.params.id))) return undefined;

    const deletedEmployee = await databaseAdapter.findByIdAndDelete('Employee', req.params.id);
    if (!deletedEmployee) {
      return res.status(404).json({
        error: 'Not found',
        message: 'Employee not found'
      });
    }

    res.status(200).json({
      message: 'Employee deleted successfully',
      data: deletedEmployee
    });
  } catch (error) {
    res.status(500).json({
      error: 'Internal server error',
      message: error.message
    });
  }
};