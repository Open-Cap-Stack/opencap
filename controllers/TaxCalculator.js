/**
 * TaxCalculator Controller - ZeroDB Migration
 * Issue #20 - Batch 3 Controllers
 * Uses TaxCalculator model directly for database operations
 */

const TaxCalculator = require('../models/TaxCalculator');

const {
  resolveTargetCompanyId,
  assertCompanyOwnership,
  stripTenancyFields,
} = require('../middleware/companyScope');

/**
 * Issue #1073: resolve a tax calculation and confirm it belongs to the caller's
 * company, before reading, writing or deleting it.
 *
 * The three by-ID handlers had no tenancy check at all, so any
 * super_admin/admin/founder/accountant could read, overwrite or delete another
 * company's record by id. The route gate (`hasRole([...])`) only establishes
 * that the caller HAS a role, never that the record is theirs.
 *
 * This could not be fixed as the issue described until `companyId` existed on
 * the model — see the note in models/TaxCalculator.js. With no tenancy field,
 * `assertCompanyOwnership` would have denied every row.
 *
 * Returns the record when access is allowed; otherwise the response has already
 * been sent (404 for absent, 403 for another company's) and the caller must
 * return immediately.
 */
const resolveOwnedCalculation = async (req, res) => {
  const record = await TaxCalculator.findById(req.params.id);
  if (!record) {
    res.status(404).json({ message: 'Tax calculation not found' });
    return null;
  }
  // assertCompanyOwnership sends its own 403, and denies a record whose tenancy
  // cannot be established under any known field (#970) — which is exactly what
  // legacy pre-#1146 rows look like.
  if (!assertCompanyOwnership(req, res, record)) {
    return null;
  }
  return record;
};
// Calculate tax and create a new tax calculation record
exports.calculateTax = async (req, res) => {
  try {
    const { calculationId, SaleScenario, ShareClassInvolved, SaleAmount, TaxRate, TaxImplication, TaxDueDate } = req.body;

    if (!SaleScenario || !ShareClassInvolved || !SaleAmount || !TaxRate || !TaxImplication || !TaxDueDate) {
      return res.status(400).json({ message: 'Invalid tax calculation data' });
    }

    const CalculatedTax = SaleAmount * TaxRate;

    // Issue #1146/#1073: companyId was never persisted, so every row was
    // created company-less — which is what made the list filter match nothing
    // and the by-ID handlers impossible to scope. Refuse rather than write
    // another untenanted row: a record nobody can be shown to own is the thing
    // both issues are about.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ message: 'Access denied: no company scope' });
    }

    const taxData = {
      companyId,
      calculationId,
      SaleScenario,
      ShareClassInvolved,
      SaleAmount,
      TaxRate,
      TaxImplication,
      CalculatedTax,
      TaxDueDate,
    };

    const savedCalculation = await TaxCalculator.create(taxData);
    return res.status(201).json(savedCalculation);
  } catch (error) {
    console.error('Tax calculation error:', error);
    if (error.name === 'ValidationError') {
      return res.status(400).json({ message: error.message });
    }
    if (error.name === 'DuplicateError') {
      return res.status(409).json({ message: error.message });
    }
    res.status(500).json({ message: 'Server error' });
  }
};

// Get all tax calculations
exports.getTaxCalculations = async (req, res) => {
  try {
    // Issue #1146: this was `if (companyId) query.companyId = companyId`, whose
    // failure direction was the unsafe one — a caller with no company scope got
    // an UNFILTERED list of every company's tax calculations, while a
    // legitimate user got an empty one (no row carried the field). Refuse the
    // scopeless caller outright (#970/#1033) rather than widening the query.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ message: 'Access denied: no company scope' });
    }
    const taxCalculations = await TaxCalculator.find({ companyId });
    // Return 200 with empty array for consistent REST API behavior
    res.status(200).json({ taxCalculations: taxCalculations || [] });
  } catch (error) {
    console.error('Error fetching tax calculations:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

// Get a tax calculation by ID
exports.getTaxCalculationById = async (req, res) => {
  try {
    const taxCalculation = await resolveOwnedCalculation(req, res);
    if (!taxCalculation) return undefined;
    res.status(200).json({ taxCalculation });
  } catch (error) {
    console.error('Error fetching tax calculation:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

// Delete a tax calculation by ID
exports.deleteTaxCalculation = async (req, res) => {
  try {
    // Issue #1073: resolve and authorize BEFORE the irreversible delete. This
    // previously deleted by raw id with no check of any kind.
    const existing = await resolveOwnedCalculation(req, res);
    if (!existing) return undefined;

    const taxCalculation = await TaxCalculator.findByIdAndDelete(req.params.id);
    if (!taxCalculation) {
      return res.status(404).json({ message: 'Tax calculation not found' });
    }
    res.status(200).json({ message: 'Tax calculation deleted' });
  } catch (error) {
    console.error('Error deleting tax calculation:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

// Update a tax calculation by ID
exports.updateTaxCalculation = async (req, res) => {
  try {
    const { id } = req.params;
    const { SaleAmount, TaxRate } = req.body;

    // Issue #1073: resolve and authorize once, up front. This handler used to
    // fetch the record (only on the recalculation branch) with no tenancy
    // check, then write by raw id — so a caller could overwrite another
    // company's record, and could skip even the fetch by supplying
    // CalculatedTax directly.
    const currentCalculation = await resolveOwnedCalculation(req, res);
    if (!currentCalculation) return undefined;

    // Issue #1170's shape: the ownership check above answers "may this caller
    // edit this record?" — not "may this caller change which company owns it?".
    // Strip before anything is derived from the payload.
    const updates = stripTenancyFields(req.body, req.user);

    // Issue #1565: CalculatedTax is derived, never supplied. The old guard was
    //
    //   if ((SaleAmount !== undefined || TaxRate !== undefined) && !updates.CalculatedTax)
    //
    // which let the caller switch server-side recalculation OFF just by
    // including the field — `stripTenancyFields` removes only companyId
    // aliases, so the body's value reached `findByIdAndUpdate` verbatim and the
    // stored "calculated" figure could diverge from the inputs it is defined as
    // being derived from.
    //
    // #1073's comment above already named this bypass ("could skip even the
    // fetch by supplying CalculatedTax directly"); that fix closed the tenancy
    // half and left the integrity half open.
    //
    // Dropping the field unconditionally, BEFORE the branch, rather than just
    // deleting `&& !updates.CalculatedTax` — which would have left two of the
    // three ways in still open:
    //
    //   - a body with ONLY CalculatedTax never enters the branch at all, so the
    //     divergent write would still land by that route;
    //   - `!updates.CalculatedTax` is a TRUTHINESS test, so `CalculatedTax: 0`
    //     was the one client value that DID get recalculated while every
    //     non-zero one did not. Presence, not truthiness, is the correct test,
    //     and deleting the field sidesteps the distinction entirely.
    //
    // This matches `calculateTax`, which does not even destructure
    // CalculatedTax from the body and always computes it — so a client value is
    // already ignored at create time. Validating the caller's number instead
    // would have made update accept something create rejects.
    delete updates.CalculatedTax;

    // If updating SaleAmount or TaxRate, recalculate CalculatedTax
    if (SaleAmount !== undefined || TaxRate !== undefined) {
      // Use provided values or existing values
      const updatedSaleAmount = SaleAmount !== undefined ? SaleAmount : currentCalculation.SaleAmount;
      const updatedTaxRate = TaxRate !== undefined ? TaxRate : currentCalculation.TaxRate;

      // Validate numeric values
      if (isNaN(updatedSaleAmount) || isNaN(updatedTaxRate) || updatedTaxRate < 0 || updatedTaxRate > 1) {
        return res.status(400).json({ message: 'Invalid tax calculation data' });
      }

      // Calculate new tax amount. A legitimate zero (TaxRate: 0) is stored as
      // zero — after the delete above there is no client value left for a falsy
      // result to be confused with.
      updates.CalculatedTax = updatedSaleAmount * updatedTaxRate;
    }

    // Prevent calculationId from being updated (it's the unique identifier)
    if (updates.calculationId) {
      delete updates.calculationId;
    }

    const updatedCalculation = await TaxCalculator.findByIdAndUpdate(
      id,
      updates,
      { new: true }
    );

    if (!updatedCalculation) {
      return res.status(404).json({ message: 'Tax calculation not found' });
    }

    res.status(200).json({ taxCalculation: updatedCalculation });
  } catch (error) {
    console.error('Tax calculation update error:', error);
    res.status(500).json({ message: 'Server error' });
  }
};
