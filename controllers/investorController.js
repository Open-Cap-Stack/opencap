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

async function getCompanyPlanId(companyId) {
  if (!companyId) return 'free';
  try {
    const sub = await databaseAdapter.findOne('Subscription', {
      companyId,
      status: { $in: ['active', 'trialing'] }
    });
    return sub?.planId || 'free';
  } catch {
    return 'free';
  }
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
    const investor = await databaseAdapter.findById('Investor', req.params.id);
    if (!investor) {
      return errorResponse(res, 404, 'Investor not found');
    }
    // Issue #1071: the resolved row must be the caller's own company, or the
    // shared platform-tier directory. See canReadInvestor for why the tier
    // matters — scoping to req.user.companyId alone would break the paid
    // investor-database feature.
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
    const visible = rows.filter((inv) => canReadInvestor(inv, req.user));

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
    const existing = await databaseAdapter.findById('Investor', req.params.id);
    if (!existing) {
      return errorResponse(res, 404, 'Investor not found');
    }
    // canWriteInvestor, not canReadInvestor: a tenant may READ the shared
    // platform directory but must never MUTATE it, since those rows are served
    // to every other tenant.
    if (!canWriteInvestor(existing, req.user)) {
      return denyInvestorAccess(res);
    }

    const investor = await databaseAdapter.findByIdAndUpdate(
      'Investor',
      req.params.id,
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
    const existing = await databaseAdapter.findById('Investor', req.params.id);
    if (!existing) {
      return errorResponse(res, 404, 'Investor not found');
    }
    if (!canWriteInvestor(existing, req.user)) {
      return denyInvestorAccess(res);
    }

    const investor = await databaseAdapter.findByIdAndDelete('Investor', req.params.id);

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
    const visibleInvestors = investors.filter((inv) => canReadInvestor(inv, req.user));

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
