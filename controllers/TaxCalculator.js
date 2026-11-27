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

/**
 * Issue #2029: is this request-body value a usable number?
 *
 * THE DEFECT THIS CLOSES. `calculateTax` validated PRESENCE only, then did
 * `SaleAmount * TaxRate`. `*` coerces, so a non-numeric body value produced
 * `NaN` rather than throwing — and `'not-a-number'` is truthy, so the presence
 * guard passed it. `NaN` then serialises to `null` over JSON, so the client saw
 * a `201 Created` with `CalculatedTax: null`: indistinguishable from a
 * successful creation with a legitimately-unset derived field. The corrupted
 * `SaleAmount: "not-a-number"` persisted verbatim alongside it.
 *
 * WHY NOT `isNaN`, WHICH IS WHAT THE SIBLING USES. `updateTaxCalculation`
 * below guards with `isNaN(x) || TaxRate < 0 || TaxRate > 1`, and #2029
 * proposed copying exactly that. Copying it would have left real holes open,
 * because `isNaN` coerces before testing and so accepts several non-numbers
 * that the presence check does not catch either. Measured, with TaxRate 0.25:
 *
 *   SaleAmount: []        isNaN false -> CalculatedTax 0
 *   SaleAmount: [5]       isNaN false -> CalculatedTax 1.25
 *   SaleAmount: ' '       isNaN false -> CalculatedTax 0
 *   SaleAmount: true      isNaN false -> CalculatedTax 0.25
 *   SaleAmount: Infinity  isNaN false -> CalculatedTax Infinity
 *
 * Those are WORSE than the reported `NaN`, not better: `NaN`/`null` at least
 * looks unset, whereas a tax liability of `0` or `1.25` computed from `[]` or
 * `[5]` is a confident wrong number in a money field, which is the failure
 * direction this codebase keeps paying for (#1973, #1220, #1772, #1779). A
 * single-element array coercing to its element is the one most likely to
 * arrive for real, since a form that sometimes submits a repeated field sends
 * `['5000']` rather than `'5000'`.
 *
 * `Number.isFinite(Number(x))` alone is not enough either: it still admits
 * `[]`, `[5]`, `' '` and `true` for the same coercion reason. It catches only
 * the `Infinity` row above.
 *
 * SO THE TEST IS ON THE TYPE FIRST, then the value. A finite number is
 * accepted; a string is accepted only when it is non-blank and parses in FULL
 * (which rejects `'1e3abc'`, where `parseFloat` would have taken the 1000 and
 * dropped the garbage). Nothing else is accepted at all — arrays, booleans,
 * objects, null and undefined are rejected on the TYPE test, before any
 * coercion can rescue them. That type-first ordering is the whole point: every
 * value in the table above gets in by being coerced, so no amount of
 * value-checking after coercion can exclude them.
 *
 * ACCEPTED, stated so it is a decision rather than an oversight: `'0x10'` is
 * admitted, as 16. It is a complete, unambiguous numeric literal that
 * `Number()` parses in full, so it is a real number that happens to be written
 * in hex — unlike `' '` or `[]`, which are not numbers at all. Rejecting it
 * would mean hand-rolling a decimal-only grammar, and a caller who sends hex
 * gets the value they actually wrote rather than a silent zero.
 *
 * DELIBERATELY A BOUNDARY VALIDATOR, NOT `utils/numericField`. That helper's
 * own docblock says so in as many words: "do not use it to paper over a field
 * that should have been validated at the boundary — it is a read-side
 * adaptation to a store that does not enforce types, not a substitute for
 * rejecting bad input." It returns a FALLBACK for a bad value, which here
 * would mean storing a silently-zeroed tax instead of rejecting the request —
 * the very outcome being fixed. Read side coerces; write side refuses.
 *
 * @param {*} value - a request-body value that must hold a number
 * @returns {boolean} true when it is safe to do arithmetic with
 */
const isUsableNumber = (value) => {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '') return false;
  return Number.isFinite(Number(trimmed));
};

// Calculate tax and create a new tax calculation record
exports.calculateTax = async (req, res) => {
  try {
    const { calculationId, SaleScenario, ShareClassInvolved, SaleAmount, TaxRate, TaxImplication, TaxDueDate } = req.body;

    if (!SaleScenario || !ShareClassInvolved || !SaleAmount || !TaxRate || !TaxImplication || !TaxDueDate) {
      return res.status(400).json({ message: 'Invalid tax calculation data' });
    }

    // Issue #2029: validate the TYPE, not just presence, before deriving money
    // from it. See `isUsableNumber` above for why this is not `isNaN` — the
    // sibling's spelling would still admit `[]`, `[5]`, `' '`, `true` and
    // `Infinity`, each of which yields a confident wrong CalculatedTax rather
    // than the reported NaN.
    //
    // The RANGE check closes the issue's secondary finding: `TaxRate` is a
    // fraction, and `updateTaxCalculation` has always bounded it to [0, 1]
    // while create accepted anything. A `TaxRate: 5` meant a 500% liability
    // written at creation time that the update path would then refuse to
    // recalculate — the two handlers disagreed about what a valid rate is, so
    // a row could exist that could never legally be edited.
    //
    // `0` is a legitimate rate, so the bound is `< 0`, not `<= 0`. The
    // presence guard above already rejects a literal `0` TaxRate as falsy,
    // which is a pre-existing behaviour this change deliberately does NOT
    // alter: widening it is a separate decision about whether a zero-rate
    // scenario should be creatable, and quietly changing what the endpoint
    // accepts while fixing a validation hole is how a fix grows a second bug.
    if (
      !isUsableNumber(SaleAmount) ||
      !isUsableNumber(TaxRate) ||
      Number(TaxRate) < 0 ||
      Number(TaxRate) > 1
    ) {
      return res.status(400).json({ message: 'Invalid tax calculation data' });
    }

    // Coerced explicitly rather than relying on `*`. The validator above
    // accepts the numeric STRING an HTML form sends, so without this the
    // multiplication would be the only thing converting it — and `SaleAmount`
    // would still persist as a string beside a numeric `CalculatedTax`, which
    // is the string-typed-money shape #1220/#1772/#1779 exist because of.
    const numericSaleAmount = Number(SaleAmount);
    const numericTaxRate = Number(TaxRate);
    const CalculatedTax = numericSaleAmount * numericTaxRate;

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
      // Issue #2029: the COERCED numbers are persisted, not the raw body
      // values. Storing `SaleAmount: "5000"` beside `CalculatedTax: 1250`
      // leaves a string in a declared-numeric money field, and the read side
      // then has to rescue it — `"1000000" + "4000000"` concatenating to
      // "010000004000000" is #1772, and `'500000' > '2000000'` being true is
      // #1220. The boundary is where a number should become a number; fixing it
      // downstream is the read-side adaptation `utils/numericField` exists for
      // and explicitly tells callers not to rely on in place of validation.
      SaleAmount: numericSaleAmount,
      TaxRate: numericTaxRate,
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

      // Validate numeric values.
      //
      // Issue #2029: this used `isNaN`, which was the stricter of the two
      // handlers (create validated presence only) and is why #2029 proposed
      // copying it to create. It is still not strict ENOUGH, because `isNaN`
      // coerces before testing: `[]`, `[5]`, `' '`, `true` and `Infinity` all
      // pass it and all yield a confident wrong CalculatedTax — 0, 1.25, 0,
      // 0.25 and Infinity respectively at a rate of 0.25. So both handlers now
      // share `isUsableNumber`, which tests the TYPE before the value.
      //
      // Raised on BOTH handlers rather than only on create, deliberately. The
      // issue's own secondary finding is that create and update disagreed
      // about what a valid rate is, which let a row exist that could never
      // legally be edited. Hardening one side only would have left the same
      // class of disagreement in place, merely pointing the other way: update
      // would then accept an `[5]` that create rejects.
      if (
        !isUsableNumber(updatedSaleAmount) ||
        !isUsableNumber(updatedTaxRate) ||
        Number(updatedTaxRate) < 0 ||
        Number(updatedTaxRate) > 1
      ) {
        return res.status(400).json({ message: 'Invalid tax calculation data' });
      }

      // Calculate new tax amount. A legitimate zero (TaxRate: 0) is stored as
      // zero — after the delete above there is no client value left for a falsy
      // result to be confused with.
      //
      // #2029: coerced for the same reason as create, with one extra wrinkle.
      // `updatedSaleAmount`/`updatedTaxRate` fall back to the STORED record
      // when only one of the two is being changed, and a stored value can be a
      // string (ZeroDB returns declared-numeric fields as strings, #1220). So
      // `*` was the only thing converting either of them.
      const numericUpdatedSaleAmount = Number(updatedSaleAmount);
      const numericUpdatedTaxRate = Number(updatedTaxRate);

      // Only a field the CALLER actually supplied is written back, coerced.
      // Deliberately not an unconditional writeback of both: when the caller
      // sends one field, the other's value comes from the stored row, and
      // writing it back would turn a one-field PATCH into a two-field write.
      // It would be a value-preserving write — the number equals the string it
      // normalises — but it would still touch a field the request never named,
      // and quietly broadening what a PATCH writes while fixing a validation
      // hole is how a fix grows a second bug. Normalising legacy string rows
      // is a migration question (#1365's measure-first rule), not something to
      // smuggle into an unrelated handler.
      if (SaleAmount !== undefined) updates.SaleAmount = numericUpdatedSaleAmount;
      if (TaxRate !== undefined) updates.TaxRate = numericUpdatedTaxRate;

      updates.CalculatedTax = numericUpdatedSaleAmount * numericUpdatedTaxRate;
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
