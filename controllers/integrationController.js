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

/**
 * Issue #2040 part 2: the row carried no tenancy.
 *
 * The write was exactly four fields, none of them a company — no `companyId`
 * from `req.user`, none from the body. Meanwhile
 * `scripts/createZeroDBTables.js:897` declares `CompanyID: { notNull: true }`
 * on the `integrations` table it names as this model's destination, so the
 * schema the repo INTENDS says tenancy is required and the write path supplied
 * none.
 *
 * WHY THIS IS ACTIONABLE NOW WHEN #1994 RIGHTLY DEFERRED IT. #1994 filed this
 * as a forward risk rather than a live defect, which was correct at the time:
 * the write landed in a singular `integration_module` table nothing read, so
 * there was nothing to attribute and nothing to leak. #2038 repointed it
 * through the model, which is bound to `companies` and stamps `_type`. The rows
 * are now READABLE, and an unattributed readable row is the thing worth
 * preventing.
 *
 * WHAT THIS DOES NOT DECIDE. #2040 is blocked-on-decision on "are integration
 * modules per-company or platform-wide?", and this does not answer it. Only the
 * strictly-safer half is done, and it is safer under BOTH answers because the
 * two failure modes are not symmetric:
 *
 *   - If modules turn out to be platform-wide, a stamped `companyId` is merely
 *     a redundant field. A platform-wide read ignores it; one migration drops
 *     it.
 *   - If they turn out to be per-company, an UNSTAMPED row is unattributable
 *     forever. There is no author column, no audit row naming the creator and
 *     no read endpoint whose logs could be mined, so the information needed to
 *     attribute it was never recorded and cannot be reconstructed.
 *
 * A tenanted row can always be widened later; an untenanted one cannot be
 * narrowed. So recording it is the default that survives either decision.
 *
 * NO READ SCOPING IS ADDED, deliberately. There is no read or list endpoint for
 * these rows, and how a read should scope IS the open product question. Only
 * the write is touched, and the test pins that no read route appeared.
 *
 * SHAPE COPIED FROM THE SIBLING, NOT INVENTED. `investmentTrackerController` is
 * the same model over the same shared table and was hardened for exactly this
 * in #1013: server-pinned `companyId`, no `req.body` fallback, explicit field
 * list, 403 when the caller has no company. #2040 notes the two are "otherwise
 * identical in shape, so whatever the answer is, it should probably match"; the
 * parity is asserted in the test rather than left as a claim here.
 *
 * ONE HAZARD, AND IT IS ALREADY DEFENDED — BUT NOT TAKEN ON TRUST. `companies`
 * is shared by four models (#1636) and `Company`'s own identity field is also
 * named `companyId`, so a tenanted module row is field-for-field Company-shaped.
 * This is the FIRST write in the repo to put a `companyId` on a foreign row of
 * that table, which makes true the condition `models/Company.js:262` was
 * written against:
 *
 *     // never exploitable today (no foreign row carries a companyId),
 *     // but it must stay that way if one ever gains the field.
 *
 * #1675's `_type`-based `isCompanyRow` refuses such a row, and the test
 * exercises that BEHAVIOURALLY against the new shape — seeding the table and
 * performing a real `Company` read — because this change is what arms the
 * hazard the guard exists for.
 */
const integrationModel = require('../models/integrationModel');

async function createIntegrationModule(req, res, next) {
  try {
    const { IntegrationID, ToolName, Description, Link } = req.body;

    // #2040: pin the company server-side. Deliberately NO `|| req.body.companyId`
    // fallback — that is the #1203 write-side tenancy override, and unlike the
    // sibling's pre-#1013 version it would be LIVE rather than dead here,
    // because the value now reaches the write. The JWT is the only source.
    const companyId = req.user?.companyId;

    // An unattributable row is the defect being fixed, so a scopeless caller
    // must not be able to create one by another path. Denying is safe and
    // matches the sibling: the shared read gate already denies indeterminable
    // tenancy rather than allowing it (#970).
    if (!companyId) {
      return res.status(403).json({ message: 'Company association required to create an integration module' });
    }

    // Explicit field list, not a `{ ...req.body }` spread: a spread would
    // re-admit arbitrary caller-authored columns, including one of the six
    // tenancy aliases #970 documents, which a later scoped read could resolve
    // in preference to the server-pinned companyId.
    const integrationData = {
      IntegrationID,
      ToolName,
      Description,
      Link,
      companyId,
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
