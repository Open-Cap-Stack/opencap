/**
 * Investor Controller
 *
 * Issue #20: Migrate remaining controllers to ZeroDB (Batch 2)
 *
 * Handles CRUD operations for investors using DatabaseAdapter
 * for ZeroDB migration support
 */

const databaseAdapter = require('../services/databaseAdapter');
const { errorResponse } = require('../middleware/errorResponse');
const { getPlanById } = require('../config/stripe');
const { isPlatformRole, resolveTargetCompanyId } = require('../middleware/companyScope');
// Issue #1894: the ONE definition of "is this row actually an investor?"
// (#1626). Needed HERE because this controller resolves through
// databaseAdapter, which maps `Investor` to the shared `stakeholders` table
// and applies no `_type` predicate — so every row-type guard inside
// models/Investor.js was bypassed on these paths. Imported rather than
// reimplemented: a second copy of this predicate is how the shared-table
// family keeps recurring (#984/#1148's standing lesson).
const { isInvestorRow } = require('../models/Investor');

// Investor types surfaced in SPV co-investor signals (VC funds & angel syndicates only)
const SPV_SIGNAL_TYPES = ['venture_capital', 'angel', 'Venture Capital', 'Angel'];

/**
 * Issue #1071: the sentinel companyId for the GLOBAL investor master database.
 *
 * This table is deliberately TWO-TIER, which is the detail that makes a naive
 * "scope everything to req.user.companyId" fix wrong here:
 *
 *   companyId: 'platform'  -> the shared VC/angel fund directory that every
 *                             paid tenant legitimately searches. Seeded by
 *                             bulkCreateInvestors, whose own code comments this
 *                             value as "global master database entry", and read
 *                             by searchInvestors, which queries the whole table
 *                             ON PURPOSE to power the SPV co-investor
 *                             typeahead. It is a paid feature, gated on
 *                             plan.limits.investorDatabaseAccess.
 *
 *   companyId: <tenant>    -> that tenant's own investor records, which are
 *                             private to it.
 *
 * So the scoping rule is "your own company's rows, PLUS the platform tier",
 * not "your own company's rows". Confining reads to req.user.companyId alone
 * would silently break the investor-database feature customers pay for, while
 * leaving the actual cross-tenant hole (another TENANT's private investors)
 * open or closed by accident rather than by design.
 *
 * Writes are not two-tier: a tenant may never mutate a platform row, because
 * that row is shared with every other tenant. bulkCreateInvestors remains the
 * only path that writes the platform tier, and it is admin-gated.
 */
const PLATFORM_TIER = 'platform';

/**
 * Issue #1071: may this caller READ this investor row?
 *
 * True for the caller's own company, for the shared platform tier, and for a
 * platform-role operator. A row whose tenancy cannot be determined is DENIED
 * (#970) rather than treated as public — note this is NOT the same as the
 * platform tier, which is an explicit opt-in value, whereas a missing
 * companyId is an unattributable row.
 *
 * Deliberately not middleware/companyScope's isCompanyScopeSatisfied: that
 * helper has no concept of a shared tier, so it would deny every platform row
 * to every tenant. The platform-role and #970 rules are reproduced here only
 * because the tier rule has to be layered on top; `isPlatformRole` is imported
 * rather than re-spelled so the post-#1007 role set is still inherited.
 */
const canReadInvestor = (investor, user) => {
  if (!investor) return false;
  if (isPlatformRole(user?.role)) return true;

  const owner = investor.companyId;
  if (owner === undefined || owner === null || owner === '') return false;
  if (owner === PLATFORM_TIER) return true;

  return !!user?.companyId && String(owner) === String(user.companyId);
};

/**
 * Issue #1071: may this caller MUTATE this investor row?
 *
 * Stricter than the read rule by design. The platform tier is shared across
 * every tenant, so allowing a tenant to update or delete one of those rows
 * would let any single paying customer corrupt or remove entries from the
 * directory all other customers are reading — a cross-tenant write dressed up
 * as an edit to "their" search result. Only a platform-role operator may touch
 * that tier; bulkCreateInvestors (admin-gated) remains the seeding path.
 */
const canWriteInvestor = (investor, user) => {
  if (!investor) return false;
  if (isPlatformRole(user?.role)) return true;

  const owner = investor.companyId;
  if (owner === undefined || owner === null || owner === '') return false;
  if (owner === PLATFORM_TIER) return false;

  return !!user?.companyId && String(owner) === String(user.companyId);
};

/**
 * Issue #1071: 404 rather than 403 on a refusal.
 *
 * Investor ids are opaque surrogate keys, but the refusal is still made
 * indistinguishable from "no such row" because these endpoints are a natural
 * enumeration target: an investor's EXISTENCE on the platform is itself
 * commercially meaningful (it reveals who is raising from whom), independent of
 * the record's contents. Matches the existing 'Investor not found' shape in
 * this file, so the response envelope does not change.
 */
const denyInvestorAccess = (res) =>
  !!errorResponse(res, 404, 'Investor not found');

/**
 * Issue #1894: resolve a caller-supplied id to an INVESTOR row, never to some
 * other row that merely shares the table.
 *
 * ## The bug this exists to close, reproduced before fixing
 *
 * `DELETE /api/v1/investors/<a stakeholder's row_id>` answered
 * `200 {"message":"Investor deleted"}` and deleted a real `stakeholders` row.
 * On a cap-table product that is irreversible loss of a shareholder record.
 * `GET` likewise returned the stakeholder's name and share count as an
 * "investor".
 *
 * ## Why every existing guard missed it
 *
 * `models/Investor` and `models/Stakeholder` share one physical `stakeholders`
 * table (#1626). #1626 guarded Stakeholder's reads, #1658 its writes, #1675
 * made row-type guards reach base write paths — and ALL of those live in
 * `models/`. This controller never touches `models/Investor`: all four
 * single-record sites go through `databaseAdapter`, which maps `Investor` to
 * `stakeholders` and has **no `_type` predicate whatever**
 * (`grep -n "_type" services/databaseAdapter.js` returns only two comment
 * lines, both in `_modelToTableName` explaining the discriminator it then does
 * not apply). So `findById('Investor', x)` is an untyped lookup by row_id
 * (and, since #1748's follow-up, by the `investorId` business id as well).
 *
 * That is #1675's lesson one layer out: a clean model-level row-type suite is
 * not evidence this path is safe, because the whole controller resolves past
 * it — the same false-clean shape #1764 describes.
 *
 * ## Why the tenancy check did not help, and reads as though it does
 *
 * `canReadInvestor`/`canWriteInvestor` compare the resolved row's `companyId`
 * to the caller's. A same-company stakeholder row PASSES, because the row
 * genuinely belongs to that company — it is simply not an investor. Those
 * checks answer "may this caller touch this row?" correctly and never ask "is
 * this row the KIND of thing this endpoint operates on?". Two different
 * questions, and a correct answer to the first is exactly what made the
 * handler read as finished.
 *
 * ## The predicate, and why this one
 *
 * `isInvestorRow` from `models/Investor` — keyed on `investorId` PRESENCE, not
 * on `_type`. That choice is #1626's and its reasoning is worth not
 * re-litigating: `investorId` is `required: true` on this model and is never
 * written by `Stakeholder`. `_type: 'investor'` would also work — #1626
 * verified it has been stamped since the ZeroDB migration (`68644e3b`), so
 * there is no window of legacy rows lacking it — but the shared predicate is
 * the one already used by the model's own reads, and importing it keeps one
 * definition rather than adding a second.
 *
 * Refuses through `denyInvestorAccess`, so a wrong-type row is byte-identical
 * to a nonexistent one and this cannot be used to probe which stakeholder ids
 * exist (#1071's choice, inherited rather than re-decided).
 *
 * @returns {Promise<Object|null>} the investor row, or null once a 404 was sent
 */
const resolveInvestorRow = async (req, res, id) => {
  const row = await databaseAdapter.findById('Investor', id);
  // One refusal for "no such row" and "not an investor row", deliberately.
  if (!row || !isInvestorRow(row)) {
    denyInvestorAccess(res);
    return null;
  }
  return row;
};

const { getCompanyPlanId: resolveCompanyPlanId } = require('../utils/activeSubscription');

// Issue #1991: this function was BYTE-IDENTICAL in investorController,
// inviteManagementController and userController, and all three had the same
// bug: `findOne` defaults no sort and `companyId` is not unique on
// `subscriptions`, so the plan enforced against a company came from an
// ARBITRARY one of its rows. Consolidated into utils/activeSubscription.js —
// the status rank that makes it correct is exactly the knowledge that does not
// survive copy-paste (the #1949 argument).
async function getCompanyPlanId(companyId) {
  const databaseAdapter = require('../services/databaseAdapter');
  return resolveCompanyPlanId(databaseAdapter, companyId);
}

/**
 * Create a new investor
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.createInvestor = async (req, res) => {
  const {
    investorId,
    investmentAmount,
    equityPercentage,
    investorType,
    relatedFundraisingRound,
  } = req.body;

  if (
    !investorId ||
    !investmentAmount ||
    !equityPercentage ||
    !investorType ||
    !relatedFundraisingRound
  ) {
    return errorResponse(res, 400, 'All fields are required');
  }

  // Issue #1071: companyId was NEVER PERSISTED — every row this endpoint
  // created was tenant-less. That is the #1013 shape, and here it also defeats
  // the scoping this fix adds: an unattributable row is denied to everyone by
  // the #970 rule, so each investor created through this path would have become
  // immediately unreadable by its own creator. Derived from the JWT, never the
  // body, so a caller cannot file their investor under another tenant.
  const companyId = req.user?.companyId;
  if (!companyId) {
    return errorResponse(res, 403, 'No company scope — cannot create an investor');
  }

  try {
    const investor = await databaseAdapter.create('Investor', {
      investorId,
      investmentAmount,
      equityPercentage,
      investorType,
      relatedFundraisingRound,
      companyId,
    });
    res.status(201).json(investor);
  } catch (error) {
    errorResponse(res, 500, 'Error creating investor', error);
  }
};

/**
 * Get investor by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getInvestorById = async (req, res) => {
  try {
    // Issue #1894: resolve to an INVESTOR row, not to any row sharing the
    // `stakeholders` table. This returned a stakeholder's name and share count
    // as an "investor", which is also the enumeration step that made the
    // delete below targetable.
    const investor = await resolveInvestorRow(req, res, req.params.id);
    if (!investor) return undefined;
    // Issue #1071: the resolved row must be the caller's own company, or the
    // shared platform-tier directory. See canReadInvestor for why the tier
    // matters — scoping to req.user.companyId alone would break the paid
    // investor-database feature.
    //
    // Ordered AFTER the type check, and the order is not arbitrary: tenancy
    // passes for a same-company stakeholder row, so checking it first would
    // have admitted exactly the row this fix exists to refuse.
    if (!canReadInvestor(investor, req.user)) {
      return denyInvestorAccess(res);
    }
    res.status(200).json({ investor });
  } catch (error) {
    errorResponse(res, 500, 'Error fetching investor', error);
  }
};

/**
 * Get all investors
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getAllInvestors = async (req, res) => {
  try {
    // Issue #1071: this was `req.query?.companyId || req.user?.companyId` — the
    // client-supplied-override shape #950 swept elsewhere, sitting directly
    // under a comment claiming the endpoint prevented cross-tenant leakage.
    // The override came FIRST and had no role check, so any of the five
    // route-gated roles could list another tenant's investors with
    // `?companyId=<other>`. Worse, when NEITHER was present the filter stayed
    // EMPTY and the endpoint returned the entire table — the #1033 shape.
    //
    // resolveTargetCompanyId honours an override for the platform tier only,
    // and otherwise pins to the caller's own company.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId && !isPlatformRole(req.user?.role)) {
      // No scope means no rows, never "all rows".
      return res.status(200).json({ investors: [] });
    }

    const investors = await databaseAdapter.find('Investor', {}, {});
    const rows = Array.isArray(investors) ? investors : (investors?.investors ?? []);

    // Issue #1071 / #979: filtered in memory against the per-row rule rather
    // than by a datastore filter, for two reasons. First, the result must span
    // TWO tenancy values — the caller's company and the shared 'platform'
    // directory — which a single equality filter cannot express. Second,
    // ZeroDB substring-matches JSON fields on reads and queryTable has no
    // exact-match post-filter, so `filter: { companyId: 'ainative-studio' }`
    // also matches 'ainative-studio-team', a real sibling tenant here.
    //
    // Issue #1894: `isInvestorRow` FIRST, because `databaseAdapter.find` reads
    // the shared `stakeholders` table with no `_type` predicate — this listing
    // returned Stakeholder rows as investors. That is a within-tenant
    // correctness bug on its own, and it was also the step that handed a
    // caller the row_ids needed to target the delete above, in a response they
    // are entitled to.
    const visible = rows
      .filter(isInvestorRow)
      .filter((inv) => canReadInvestor(inv, req.user));

    res.status(200).json({ investors: visible });
  } catch (error) {
    errorResponse(res, 500, 'Error fetching investors', error);
  }
};

/**
 * Update investor by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.updateInvestor = async (req, res) => {
  const {
    investorId,
    investmentAmount,
    equityPercentage,
    investorType,
    relatedFundraisingRound,
  } = req.body;

  if (
    !investorId ||
    !investmentAmount ||
    !equityPercentage ||
    !investorType ||
    !relatedFundraisingRound
  ) {
    return errorResponse(res, 400, 'All fields are required');
  }

  try {
    // Issue #1071: resolve and authorize BEFORE writing. The handler used to
    // call findByIdAndUpdate on the raw path param and decide the 404 from its
    // return value, so the write had already landed by the time anything was
    // checked — a refusal after the mutation is not a refusal.
    //
    // Issue #1894: ...and resolve to an INVESTOR row specifically. The field
    // validators above happen to reject most stakeholder-shaped payloads, so
    // this path was bounded by validation rather than by a type check — which
    // is not a guarantee: a payload satisfying the investor validators would
    // have reached findByIdAndUpdate on the same untyped resolution and
    // overwritten a stakeholder's row.
    const existing = await resolveInvestorRow(req, res, req.params.id);
    if (!existing) return undefined;
    // canWriteInvestor, not canReadInvestor: a tenant may READ the shared
    // platform directory but must never MUTATE it, since those rows are served
    // to every other tenant.
    if (!canWriteInvestor(existing, req.user)) {
      return denyInvestorAccess(res);
    }

    // Issue #1748: write by the key of the row resolved and checked above, not
    // by the raw path param — the same rule #1894 applied to deleteInvestor.
    // With `Investor` now resolvable by its `inv_…` business id, the param has
    // more than one resolvable spelling, so re-resolving it inside
    // findByIdAndUpdate would no longer be guaranteed to land on the row the
    // guard approved.
    const resolvedKey = existing.row_id || existing._id || req.params.id;
    const investor = await databaseAdapter.findByIdAndUpdate(
      'Investor',
      resolvedKey,
      {
        investorId,
        investmentAmount,
        equityPercentage,
        investorType,
        relatedFundraisingRound,
      },
      { new: true }
    );

    if (!investor) {
      return errorResponse(res, 404, 'Investor not found');
    }

    res.status(200).json(investor);
  } catch (error) {
    errorResponse(res, 500, 'Error updating investor', error);
  }
};

/**
 * Delete investor by ID
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.deleteInvestor = async (req, res) => {
  try {
    // Issue #1071: resolve and authorize BEFORE deleting, for the same reason
    // as updateInvestor — the old code deleted on the raw path param and
    // decided the 404 from the return value, so the row was already gone.
    //
    // Issue #1894: this is the destructive one. Given a stakeholder's row_id
    // this answered 200 "Investor deleted" and deleted a real cap-table
    // shareholder record. It also bypasses #1678's guard — which refuses a
    // stakeholder delete that would orphan live equity — because it never goes
    // through the stakeholder delete handler at all.
    const existing = await resolveInvestorRow(req, res, req.params.id);
    if (!existing) return undefined;
    if (!canWriteInvestor(existing, req.user)) {
      return denyInvestorAccess(res);
    }

    // Issue #1894: delete by the key of the row we RESOLVED and type-checked,
    // not by the raw path param. `findByIdAndDelete` re-resolves internally
    // (`_id`, then `row_id`, then the business-id field), so passing the param
    // again means the delete can land on a different row than the one that was
    // checked — the "resolved by one id, written by another" shape this
    // session has hit repeatedly (#1550, #905, #1821). Bounded in practice
    // today because the resolution is deterministic, but the guard above is
    // worthless if the write does not target the same row it approved.
    const resolvedKey = existing.row_id || existing._id || req.params.id;
    const investor = await databaseAdapter.findByIdAndDelete('Investor', resolvedKey);

    if (!investor) {
      return errorResponse(res, 404, 'Investor not found');
    }

    res.status(200).json({ message: 'Investor deleted' });
  } catch (error) {
    errorResponse(res, 500, 'Error deleting investor', error);
  }
};

/**
 * Search investors by name — returns only VC funds & angel syndicates.
 * Used by the SPV wizard co-investor typeahead to add deal signals.
 * Requires starter plan or above (investor database is a paid feature).
 *
 * GET /api/v1/investor/search?q=<query>&limit=<n>
 */
exports.searchInvestors = async (req, res) => {
  try {
    // Gate: investor database is not available on the free plan
    const companyId = req.user?.companyId;
    const planId = await getCompanyPlanId(companyId);
    const plan = getPlanById(planId);
    if (!plan?.limits?.investorDatabaseAccess) {
      return res.status(403).json({
        error: 'Investor database access requires a paid plan. Upgrade to Starter or above.',
        code: 'PLAN_FEATURE_RESTRICTED',
        requiredPlan: 'starter'
      });
    }

    const q = (req.query.q || '').toLowerCase().trim();
    const limit = Math.min(parseInt(req.query.limit, 10) || 10, 50);

    // Only return VC funds and angel syndicates — used for SPV deal signals
    const all = await databaseAdapter.find('Investor', {}, {});
    const investors = Array.isArray(all) ? all : (all.investors ?? []);

    // Issue #1071: the whole-table read here is INTENTIONAL — this endpoint
    // exists to search the shared platform-tier fund directory — but it was
    // completely unfiltered, so it also surfaced every other TENANT's private
    // investor records to anyone on a paid plan. The investorType filter below
    // is not a tenancy control: a rival's angel and VC investors are exactly
    // the rows that pass it, so the leak was of precisely the most sensitive
    // records (who is raising from whom).
    //
    // canReadInvestor keeps the platform tier visible, which is the feature,
    // while confining the per-company tier to the caller's own rows.
    //
    // Issue #1894: `isInvestorRow` first, for the same reason as
    // getAllInvestors — this is another untyped read of the shared
    // `stakeholders` table. This endpoint happens to be bounded already by the
    // `SPV_SIGNAL_TYPES` filter below, which no Stakeholder row satisfies, but
    // that is incidental and not a type control: it is a product filter on
    // `investorType`, and the next person to widen or remove it would silently
    // reopen a stakeholder leak here. Made explicit rather than left resting
    // on a coincidence.
    const visibleInvestors = investors
      .filter(isInvestorRow)
      .filter((inv) => canReadInvestor(inv, req.user));

    const signalInvestors = visibleInvestors.filter((inv) =>
      SPV_SIGNAL_TYPES.includes(inv.investorType)
    );

    const filtered = q
      ? signalInvestors.filter((inv) =>
          inv.name?.toLowerCase().includes(q) ||
          inv.email?.toLowerCase().includes(q)
        )
      : signalInvestors;

    res.status(200).json({ investors: filtered.slice(0, limit) });
  } catch (error) {
    errorResponse(res, 500, 'Error searching investors', error);
  }
};

/**
 * Bulk create investors — platform admin seeding endpoint.
 * Used to populate the master VC/angel fund database that paid users search.
 * Restricted to admin role only (internal platform operation).
 *
 * POST /api/v1/investor/bulk
 */
exports.bulkCreateInvestors = async (req, res) => {
  try {
    // Issue #1071: this was `req.user?.role !== 'admin'`, which was wrong in
    // both directions.
    //
    // Too narrow: it EXCLUDED super_admin, the one role that is actually a
    // platform operator — the real platform administrator could not use the
    // endpoint whose own error message says it is for platform administrators.
    //
    // Too broad: post-#1007/#1008 plain `admin` is COMPANY-scoped, so every
    // tenant's own admin passed this gate and could seed the shared
    // 'platform' master directory that all other tenants read, or set
    // `inv.companyId` to another tenant's id and write rows directly into
    // their private investor list. Seeding a global directory is a
    // platform-operator action, so it is gated on the platform role.
    if (!isPlatformRole(req.user?.role)) {
      return res.status(403).json({
        error: 'Investor bulk seeding is restricted to platform administrators.',
        code: 'ADMIN_REQUIRED'
      });
    }

    const { investors } = req.body;
    if (!Array.isArray(investors) || investors.length === 0) {
      return errorResponse(res, 400, 'investors array is required');
    }

    const results = [];
    const errors = [];

    for (const inv of investors) {
      try {
        // Issue #1071: `...inv` came LAST, so it overrode every key spelled
        // above it — including the computed companyId default and the generated
        // investorId. The defaults read as authoritative and were not. Spread
        // first, then the resolved fields, so what this handler decides wins.
        const created = await databaseAdapter.create('Investor', {
          ...inv,
          investorId: inv.investorId || `inv_${Date.now()}_${Math.random().toString(36).slice(2)}`,
          name: inv.name,
          investorType: inv.investorType || 'venture_capital',
          // 'platform' = global master database entry, readable by every
          // tenant. Still honours an explicit per-tenant companyId, because
          // only a platform operator reaches this handler now and seeding a
          // specific tenant's list is a legitimate operator action.
          companyId: inv.companyId || PLATFORM_TIER,
          email: inv.email,
        });
        results.push(created);
      } catch (err) {
        errors.push({ name: inv.name, error: err.message });
      }
    }

    res.status(201).json({ created: results.length, errors });
  } catch (error) {
    errorResponse(res, 500, 'Error bulk creating investors', error);
  }
};
