/**
 * Investment Tracker Controller - ZeroDB Migration
 * Issue #20 - Batch 3 Controllers
 * Uses DatabaseAdapter for database-agnostic operations
 */

const databaseAdapter = require('../services/databaseAdapter');

const MODEL_NAME = 'InvestmentTracker';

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

    const savedInvestment = await databaseAdapter.create(MODEL_NAME, investmentData);
    res.status(201).json(savedInvestment);
  } catch (error) {
    console.log(error); // Log the error for debugging
    next(error);
  }
}

module.exports = {
  trackInvestment,
};
