/**
 * Integration Controller - ZeroDB Migration
 * Issue #20 - Batch 3 Controllers
 * Uses DatabaseAdapter for database-agnostic operations
 */

/**
 * Issue #1994: this wrote through `databaseAdapter.create('IntegrationModule')`
 * and answered 201 into a table nothing reads.
 *
 * `_modelToTableName` has no entry for `IntegrationModule` and its pluraliser
 * does not pluralise, so the write resolved to a SINGULAR `integration_module`
 * table — #1023's mechanism, though this model is not among that issue's 74.
 * Nothing reads it: every occurrence of that string outside tests is a `_type`
 * discriminator value inside `row_data`, written by `models/integrationModel.js`
 * — which builds on `createModel('companies', ...)`. Three names for one
 * concept, and the live endpoint used the one nothing else knew about.
 *
 * THE FIX IS TO USE THE MODEL, not to add a table. The model already resolves
 * the right one, and going through it restores three things this bypass dropped:
 *
 *   1. `validateIntegration` - without it `POST {}` was accepted and answered
 *      201. Measured, not inferred.
 *   2. The `findByIntegrationId` uniqueness pre-check that throws
 *      `code: 11000`. The 11000 branch below has existed all along and could
 *      never fire, because the adapter path raises no such error - which is
 *      precisely why the gap looked covered.
 *   3. The `_type: 'integration_module'` stamp. `companies` is shared by four
 *      models (#1636), so a row without it is indistinguishable from a company
 *      to every read - the concrete reason the bypassed write was unreadable
 *      rather than merely misfiled.
 *
 * It also makes ~60 lines of previously unreachable hardening live for the
 * first time: #1636's `isIntegrationModuleRow` read predicate and #1675's
 * `setRowTypeGuard` on the write seam, whose reproduced case was this model's
 * own `updateByIntegrationId`.
 *
 * The field list stays EXPLICIT rather than becoming a `{ ...req.body }`
 * spread, so a client-supplied `row_id` or `_type` cannot ride along - the same
 * reasoning `investmentTrackerController` records for its own field list.
 */
const integrationModel = require('../models/integrationModel');

async function createIntegrationModule(req, res, next) {
  try {
    const { IntegrationID, ToolName, Description, Link } = req.body;

    const integrationData = {
      IntegrationID,
      ToolName,
      Description,
      Link,
    };

    const newIntegrationModule = await integrationModel.create(integrationData);
    res.status(201).json(newIntegrationModule);
  } catch (error) {
    if (error.name === 'ValidationError') {
      const errorMessages = Object.values(error.errors).map(err => `${err.path}: Path \`${err.path}\` is required.`);
      return res.status(400).json({ message: errorMessages.join(' ') });
    } else if (error.code === 11000) {
      return res.status(400).json({ message: 'IntegrationID must be unique.' });
    } else if (/^Validation failed:/.test(error.message || '')) {
      // `integrationModel.create` throws a PLAIN Error for a schema violation,
      // not a Mongoose-shaped `ValidationError` carrying an `errors` map, so
      // the first branch cannot catch it. Without this the model's validation
      // would surface as a 500 - swapping a silent 201 for an opaque 500 and
      // calling it fixed.
      return res.status(400).json({ message: error.message });
    } else {
      next(error);
    }
  }
}

module.exports = {
  createIntegrationModule,
};
