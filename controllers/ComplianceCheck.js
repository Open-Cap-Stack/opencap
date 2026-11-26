/**
 * ComplianceCheck Controller
 * Issue #20: Migrate to ZeroDB via DatabaseAdapter
 */
const databaseAdapter = require('../services/databaseAdapter');

const { resolveTargetCompanyId } = require('../middleware/companyScope');
// Create a new compliance check
exports.createComplianceCheck = async (req, res) => {
  try {
    const { CheckID, SPVID, RegulationType, Status, Details, Timestamp, LastCheckedBy } = req.body;

    // Validate required fields
    const missingFields = [];
    if (!CheckID) missingFields.push('CheckID');
    if (!SPVID) missingFields.push('SPVID');
    if (!RegulationType) missingFields.push('RegulationType');
    if (!Status) missingFields.push('Status');
    if (!Timestamp) missingFields.push('Timestamp');
    if (!LastCheckedBy) missingFields.push('LastCheckedBy');

    if (missingFields.length > 0) {
      return res.status(400).json({
        message: 'Failed to create compliance check',
        error: `Missing required fields: ${missingFields.join(', ')}`,
      });
    }

    // Issue #1203: this read `req.user?.companyId || req.body.companyId`.
    //
    // INERT — THIS FILE IS DEAD CODE. Recorded here so the next reader does not
    // mistake it for a live fix, and does not re-file it as one. Confirmed
    // (and independently in #1012, and by #1203's own second comment): no route
    // file requires this controller. `git grep "require.*controllers/ComplianceCheck"`
    // returns only tests/unit/controllers/ComplianceCheckController.test.js.
    // The live, mounted compliance-check endpoints are written inline in
    // routes/v1/complianceCheckRoutes.js, which does not reference this file.
    //
    // Fixed anyway, for one reason only: if this controller is ever revived and
    // wired to a route, it should not be revived carrying the exact expression
    // six issues have already closed elsewhere. The cost is three lines; the
    // alternative is a dormant landmine with a fix history that skipped it.
    //
    // Two further bugs in this same dead file, noted rather than fixed because
    // fixing unreachable code earns nothing and obscures what this PR did:
    // getComplianceChecks does `if (companyId) query.companyId = companyId`
    // (falsy companyId -> no filter -> every tenant's rows, the #845/#846
    // shape), and deleteComplianceCheck has no ownership check at all. #1012
    // suggests deleting the file; that is the better end state than fixing it
    // piecemeal, and is not this PR's call to make.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({
        message: 'Failed to create compliance check',
        error: 'Access denied: no company scope',
      });
    }

    const complianceData = {
      CheckID,
      SPVID,
      RegulationType,
      Status,
      Details,
      Timestamp,
      LastCheckedBy,
      companyId,
    };

    const savedComplianceCheck = await databaseAdapter.create('ComplianceCheck', complianceData);
    res.status(201).json(savedComplianceCheck);
  } catch (error) {
    console.error('Error creating compliance check:', error.message);
    res.status(500).json({
      message: 'Failed to create compliance check',
      error: error.message,
    });
  }
};

// Get all compliance checks
exports.getComplianceChecks = async (req, res) => {
  try {
    const query = {};
    const companyId = resolveTargetCompanyId(req);
    if (companyId) query.companyId = companyId;
    const complianceChecks = await databaseAdapter.find('ComplianceCheck', query);
    res.status(200).json({ complianceChecks });
  } catch (error) {
    console.error('Error retrieving compliance checks:', error.message);
    res.status(500).json({
      message: 'Failed to retrieve compliance checks',
      error: error.message,
    });
  }
};

// Delete a compliance check by ID
exports.deleteComplianceCheck = async (req, res) => {
  try {
    const { id } = req.params;

    const deletedComplianceCheck = await databaseAdapter.findByIdAndDelete('ComplianceCheck', id);

    if (!deletedComplianceCheck) {
      return res.status(404).json({
        message: 'Compliance check not found',
      });
    }

    res.status(200).json({
      message: 'Compliance check deleted',
    });
  } catch (error) {
    console.error('Error deleting compliance check:', error.message);
    res.status(500).json({
      message: 'Failed to delete compliance check',
      error: error.message,
    });
  }
};
