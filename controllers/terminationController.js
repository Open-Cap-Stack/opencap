/**
 * Termination Controller
 * Issue #81: Implement Termination Equity Workflow
 *
 * API endpoints for managing employee terminations,
 * exercise windows, and equity forfeitures.
 */

const databaseAdapter = require('../services/databaseAdapter');
const terminationService = require('../services/terminationService');
const { assertCompanyOwnership, resolveTargetCompanyId,
  PLATFORM_ROLES,
} = require('../middleware/companyScope');

// Issue #1007/#1008: this file used to define its own
// `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const ADMIN_ROLES = PLATFORM_ROLES;
const isAdminCaller = (req) => ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());

/**
 * Confirm the caller may act for a companyId taken from the request (issue
 * #940). Every route in routes/v1/terminationRoutes.js is gated by
 * hasRole(['super_admin','admin','founder','manager']), which only proves the
 * caller holds one of those roles at SOME company — the list endpoints then
 * read `companyId` straight out of the query string.
 *
 * @returns {boolean} true if allowed; false once a 403 was sent
 */
const assertCompanyParam = (req, res, companyId) => {
  if (isAdminCaller(req)) return true;

  const callerCompanyId = req.user?.companyId;
  if (!callerCompanyId) {
    res.status(403).json({ error: 'Access denied: no company scope' });
    return false;
  }
  if (companyId !== callerCompanyId) {
    res.status(403).json({ error: 'Access denied: resource belongs to another company' });
    return false;
  }
  return true;
};

/**
 * Resolve the termination named by :id and confirm the caller's company owns
 * it, before any read or mutation (issue #940).
 *
 * A termination record governs an ex-employee's option exercise window, so a
 * cross-tenant write here can extend or shrink another company's exercise
 * deadlines and record share exercises against their cap table.
 *
 * Returns the record, or null once a 404/403 has been sent — callers must bail
 * out immediately on null. Delegates the comparison to the SHARED
 * assertCompanyOwnership() rather than reimplementing it, so this file cannot
 * drift out of sync with the helper the way the six local copies in #984 did.
 */
const resolveOwnedTermination = async (req, res) => {
  const termination = await databaseAdapter.findById('Termination', req.params.id);
  if (!termination) {
    res.status(404).json({ message: 'Termination not found' });
    return null;
  }
  if (!assertCompanyOwnership(req, res, termination)) return null;
  return termination;
};

/**
 * Validate that a client-supplied quantity is a positive finite number
 * (issue #975).
 *
 * The previous guards were `if (!additionalDays)` and `if (!shares || !exercisePrice)`,
 * which reject only undefined, null, 0, '' and NaN — every NEGATIVE value passed
 * straight through. A negative additionalDays SHRINKS an exercise window (and
 * can retroactively close one, destroying an ex-employee's right to exercise);
 * a negative shares count corrupts sharesExercised and can inflate the
 * remaining balance rather than draw it down.
 *
 * @param {*} value - The value to check
 * @returns {boolean} true when value is a finite number greater than zero
 */
const isPositiveNumber = (value) => {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0;
};

/**
 * Create a new termination record
 * POST /api/v1/terminations
 */
exports.createTermination = async (req, res) => {
  try {
    const {
      employeeId,
      companyId,
      terminationDate,
      terminationType,
      grants
    } = req.body;

    // Validate required fields
    if (!employeeId || !companyId || !terminationDate || !terminationType) {
      return res.status(400).json({
        error: 'Missing required fields: employeeId, companyId, terminationDate, terminationType'
      });
    }

    // Issue #940: the JWT already won here, but a caller with no company
    // scope could still inject one and create a termination under another
    // tenant. resolveTargetCompanyId honours a body override only for
    // admin/super_admin (#795 shape).
    const resolvedCompanyId = resolveTargetCompanyId(req);
    if (!resolvedCompanyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }
    req.body.companyId = resolvedCompanyId;

    const termination = await terminationService.processTermination(req.body);
    res.status(201).json(termination);
  } catch (error) {
    if (error.message === 'Invalid termination type') {
      return res.status(400).json({ error: error.message });
    }
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get all terminations for a company
 * GET /api/v1/terminations
 */
exports.getTerminations = async (req, res) => {
  try {
    const { companyId, status, terminationType, startDate, endDate, limit } = req.query;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    // Issue #940: the query companyId was passed to the service unchecked.
    if (!assertCompanyParam(req, res, companyId)) return;

    const filters = {};
    if (status) filters.status = status;
    if (terminationType) filters.terminationType = terminationType;
    if (startDate) filters.startDate = startDate;
    if (endDate) filters.endDate = endDate;
    if (limit) filters.limit = limit;

    const terminations = await terminationService.getTerminationsByCompany(companyId, filters);
    res.status(200).json(terminations);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get a termination by ID
 * GET /api/v1/terminations/:id
 */
exports.getTerminationById = async (req, res) => {
  try {
    const termination = await resolveOwnedTermination(req, res);
    if (!termination) return;

    res.status(200).json(termination);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update a termination record
 * PUT /api/v1/terminations/:id
 */
exports.updateTermination = async (req, res) => {
  try {
    // Issue #940: authorize BEFORE the write. The previous code updated first
    // and inspected the result afterwards, so a cross-tenant write had already
    // landed by the time anything was checked.
    if (!(await resolveOwnedTermination(req, res))) return;

    // companyId is not client-assignable: allowing it through would let a
    // caller move a termination record into or out of their own company.
    const updateData = { ...req.body };
    delete updateData.companyId;

    await databaseAdapter.findByIdAndUpdate(
      'Termination',
      req.params.id,
      updateData,
      { new: true }
    );

    // findByIdAndUpdate returns a modified-count object rather than the row,
    // so re-read to answer with the updated record (the #961 shape).
    const termination = await databaseAdapter.findById('Termination', req.params.id);
    res.status(200).json(termination);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Delete a termination record
 * DELETE /api/v1/terminations/:id
 */
exports.deleteTermination = async (req, res) => {
  try {
    // Issue #940: authorize before destroying the record. The old
    // `if (!termination)` guard could never fire anyway — findByIdAndDelete
    // returns an always-truthy deleted-count object — so a missing record
    // reported success exactly as a cross-tenant delete did.
    if (!(await resolveOwnedTermination(req, res))) return;

    await databaseAdapter.findByIdAndDelete('Termination', req.params.id);

    res.status(200).json({ message: 'Termination deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get exercise window status for a termination
 * GET /api/v1/terminations/:id/exercise-window
 */
exports.getExerciseWindowStatus = async (req, res) => {
  try {
    if (!(await resolveOwnedTermination(req, res))) return;

    const status = await terminationService.getExerciseWindowStatus(req.params.id);
    res.status(200).json(status);
  } catch (error) {
    if (error.message === 'Termination not found') {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Extend exercise window for a termination
 * POST /api/v1/terminations/:id/extend-window
 */
exports.extendExerciseWindow = async (req, res) => {
  try {
    const { additionalDays, reason, approvedBy } = req.body;

    if (additionalDays === undefined || additionalDays === null || additionalDays === '') {
      return res.status(400).json({ error: 'additionalDays is required' });
    }

    // Issue #975: `if (!additionalDays)` rejected only undefined/null/0/''/NaN,
    // so a NEGATIVE value passed through and SHRANK the window — enough to
    // retroactively close one and destroy an ex-employee's right to exercise.
    if (!isPositiveNumber(additionalDays)) {
      return res.status(400).json({
        error: 'additionalDays must be a positive number'
      });
    }

    // Issue #940: extending (or shrinking) another company's exercise window.
    if (!(await resolveOwnedTermination(req, res))) return;

    const termination = await terminationService.extendExerciseWindow(req.params.id, {
      additionalDays,
      reason,
      approvedBy
    });

    res.status(200).json(termination);
  } catch (error) {
    if (error.message === 'Cannot extend expired exercise window') {
      return res.status(400).json({ error: error.message });
    }
    if (error.message === 'Termination not found') {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Record share exercise for a terminated employee
 * POST /api/v1/terminations/:id/exercise
 */
exports.recordExercise = async (req, res) => {
  try {
    const { shares, exercisePrice, fmvAtExercise } = req.body;

    if (!shares || !exercisePrice) {
      return res.status(400).json({ error: 'shares and exercisePrice are required' });
    }

    // Issue #975: the guard above rejects only falsy values, so a negative
    // share count passed through and corrupted sharesExercised — subtracting a
    // negative INFLATES the remaining balance instead of drawing it down,
    // manufacturing exercisable shares that were never granted.
    if (!isPositiveNumber(shares)) {
      return res.status(400).json({ error: 'shares must be a positive number' });
    }
    if (!isPositiveNumber(exercisePrice)) {
      return res.status(400).json({ error: 'exercisePrice must be a positive number' });
    }
    if (fmvAtExercise !== undefined && fmvAtExercise !== null && !isPositiveNumber(fmvAtExercise)) {
      return res.status(400).json({ error: 'fmvAtExercise must be a positive number' });
    }

    // Issue #940: recording an exercise against another company's cap table.
    if (!(await resolveOwnedTermination(req, res))) return;

    const termination = await terminationService.recordExercise(req.params.id, {
      shares,
      exercisePrice,
      fmvAtExercise
    });

    res.status(200).json(termination);
  } catch (error) {
    if (error.message === 'Exercise window has expired' ||
        error.message === 'Insufficient shares available') {
      return res.status(400).json({ error: error.message });
    }
    if (error.message === 'Termination not found') {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Generate termination documents
 * POST /api/v1/terminations/:id/documents
 */
exports.generateDocuments = async (req, res) => {
  try {
    if (!(await resolveOwnedTermination(req, res))) return;

    const result = await terminationService.generateTerminationDocuments(req.params.id);
    res.status(200).json(result);
  } catch (error) {
    if (error.message === 'Termination not found') {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Calculate vesting for given parameters (preview)
 * POST /api/v1/terminations/calculate-vesting
 */
exports.calculateVesting = async (req, res) => {
  try {
    const { grantDate, terminationDate, totalGrantedShares, vestingSchedule } = req.body;

    if (!grantDate || !terminationDate || !totalGrantedShares || !vestingSchedule) {
      return res.status(400).json({
        error: 'Missing required fields: grantDate, terminationDate, totalGrantedShares, vestingSchedule'
      });
    }

    // Issue #975: reject a negative grant size here too. No company scoping is
    // needed on this endpoint — it is a stateless calculator over numbers from
    // the body and reads no stored record, so there is no tenant to compare
    // against. Stating that explicitly so a later sweep does not read the
    // absence of a check here as the same bug as #940.
    if (!isPositiveNumber(totalGrantedShares)) {
      return res.status(400).json({
        error: 'totalGrantedShares must be a positive number'
      });
    }

    const result = terminationService.calculateVestedShares({
      grantDate,
      terminationDate,
      totalGrantedShares,
      vestingSchedule
    });

    res.status(200).json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get terminations with exercise windows expiring soon
 * GET /api/v1/terminations/expiring-windows
 */
exports.getExpiringExerciseWindows = async (req, res) => {
  try {
    const { companyId, daysUntilExpiry = '7' } = req.query;

    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    // Issue #940: unchecked query companyId.
    if (!assertCompanyParam(req, res, companyId)) return;

    const days = parseInt(daysUntilExpiry, 10);
    const now = new Date();
    const expiryDate = new Date();
    expiryDate.setDate(expiryDate.getDate() + days);
    const nowTime = now.getTime();
    const expiryTime = expiryDate.getTime();

    // ZeroDB: Fetch all terminations with matching status, then filter dates in-memory
    // (ZeroDB doesn't support $gte/$lte operators)
    let terminations = await databaseAdapter.find('Termination', {
      companyId,
      status: 'exercise_window_open'
    });

    // Apply date range filtering in-memory
    terminations = terminations.filter(term => {
      if (!term.exerciseWindowEndDate) return false;
      const windowEndTime = new Date(term.exerciseWindowEndDate).getTime();
      return windowEndTime >= nowTime && windowEndTime <= expiryTime;
    });

    res.status(200).json(terminations);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update termination status (check for expired windows)
 * POST /api/v1/terminations/:id/update-status
 */
exports.updateStatus = async (req, res) => {
  try {
    if (!(await resolveOwnedTermination(req, res))) return;

    const termination = await terminationService.updateTerminationStatus(req.params.id);
    res.status(200).json(termination);
  } catch (error) {
    if (error.message === 'Termination not found') {
      return res.status(404).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
};
