/**
 * Investment Tracker Controller - ZeroDB Migration
 * Issue #20 - Batch 3 Controllers
 * Uses DatabaseAdapter for database-agnostic operations
 */

/**
 * Issue #1994 (the sibling instance): this wrote through
 * `databaseAdapter.create('InvestmentTracker', ...)`, which resolved to a
 * SINGULAR `investment_tracker` table — nothing reads it, no model names it,
 * and scripts/createZeroDBTables.js declares it `false`. Identical shape to
 * `IntegrationModule`, same cause (`_modelToTableName`'s pluraliser does not
 * pluralise, and neither model is in #1023's list of 74).
 *
 * This one sharpens the point: the tenancy hardening above it (#1013) is
 * correct and careful — server-pinned `companyId`, no `req.body` fallback, an
 * explicit field list — and it was applied to a write landing in a table
 * nothing reads. Verifying "does this row carry the right companyId?" requires
 * reading the row back, and reading it back was impossible.
 *
 * Routed through the model, which is bound to `companies` and stamps
 * `_type: 'investment_tracker'`. The stamp is the load-bearing part: `companies`
 * is shared by four models (#1636), so a row without it is indistinguishable
 * from a company to every read. Correcting only the adapter's table map would
 * move these writes from an orphan table into a SHARED one while leaving them
 * unidentifiable — strictly worse than the bug.
 */
const investmentTrackerModel = require('../models/investmentTrackerModel');

async function trackInvestment(req, res, next) {
  try {
    const { TrackID, Company, EquityPercentage, CurrentValue } = req.body;

    if (!TrackID || !Company || !EquityPercentage || !CurrentValue) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    // Issue #1013: this used to assign
    //   req.body.companyId = req.user?.companyId || req.body.companyId
    // and then build investmentData from the four destructured fields only.
    // Nothing downstream ever read req.body.companyId, so the assignment was
    // dead and EVERY row was written with no company association at all.
    // Pin the company server-side and actually persist it.
    //
    // Deliberately NOT restoring the `|| req.body.companyId` fallback. It was
    // harmless only because the whole expression was dead; now that the value
    // reaches the write, that fallback would be a live write-side tenancy
    // override of exactly the shape catalogued in #1203. The JWT is the only
    // source.
    const companyId = req.user?.companyId;

    // A company-less row is the bug being fixed, so a scopeless caller must not
    // be able to create one by another path. Denying is safe here: there is no
    // "platform-wide tracker row" concept for this model, and the shared read
    // gate already denies indeterminable tenancy rather than allowing it
    // (#970).
    if (!companyId) {
      return res.status(403).json({ error: 'Company association required to track an investment' });
    }

    // Explicit field list rather than a `{ ...req.body }` spread: a spread
    // would re-admit arbitrary caller-authored columns, including one of the
    // six tenancy aliases #970 documents, which a later scoped read could
    // resolve in preference to companyId.
    const investmentData = {
      TrackID,
      Company,
      EquityPercentage,
      CurrentValue,
      companyId,
    };

    const savedInvestment = await investmentTrackerModel.create(investmentData);
    res.status(201).json(savedInvestment);
  } catch (error) {
    // #1994: the model validates and pre-checks uniqueness, throwing a plain
    // Error for a schema violation and `code: 11000` for a duplicate. Without
    // these branches both would surface as a 500 — swapping a silent 201 for an
    // opaque 500 and calling it fixed. Mirrors integrationController.
    if (error.code === 11000) {
      return res.status(400).json({ message: 'TrackID must be unique.' });
    }
    if (/^Validation failed:/.test(error.message || '')) {
      return res.status(400).json({ message: error.message });
    }
    console.log(error); // Log the error for debugging
    next(error);
  }
}

module.exports = {
  trackInvestment,
};
