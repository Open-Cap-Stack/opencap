/**
 * SAFE Controller
 * Feature: Issue #64, #66, #68 - SAFE Management
 */
const SAFE = require('../models/SAFE');
const SignatureRequest = require('../models/SignatureRequest');
const SAFEConversion = require('../models/SAFEConversion');
const SAFEConversionService = require('../services/safeConversionService');
// Issue #2224: SAFEs exist in TWO physically distinct ZeroDB tables because the
// product has two write paths for the one concept:
//
//   - models/SAFE.js            table `securities`           <- POST /safes
//     (SAFE Notes page + cap_table_summary read GET /safes)  the full SAFE
//     lifecycle: draft→sent→signed→funded→converted, signatures, conversion.
//   - models/SecurityIssuance.js table `security_issuances`  <- POST /securities
//     (the Securities page) where `safe` is one value of the securityType enum.
//
// A SAFE created on the Securities page landed in `security_issuances` and was
// INVISIBLE to GET /safes, the SAFE Notes page, and cap_table_summary — the
// #2224 split. The SAFE lifecycle (signatures/funding/conversion) only ever
// lives in the `securities`/SAFE store, so that store stays canonical for a
// SAFE's own workflow. But the READ side must not pretend the other store's
// SAFEs do not exist: the GET /safes read paths UNION in the security_issuances
// SAFE rows, projected into the SAFE shape. No migration, no third source —
// just a read that covers both stores, the fix the issue asked for.
const SecurityIssuance = require('../models/SecurityIssuance');
// Issue #1771: both read through their MODELS, not databaseAdapter — see
// assertShareClassInCompany's note (1) on #1026's share_classes/securities
// table split, which makes the adapter route read a different table than the
// live API writes.
const ShareClass = require('../models/ShareClass');
const FundraisingRound = require('../models/FundraisingRoundModel');
const { assertCompanyOwnership,
  PLATFORM_ROLES,
  resolveTargetCompanyId,
  isPlatformRole,
  stripTenancyFields,
  isCompanyScopeSatisfied,
} = require('../middleware/companyScope');
const { numericField } = require('../utils/numericField');
// Issue #2229: emit an activity-log record on each successful SAFE mutation so
// the GET /activities audit feed populates. All SAFE mutations use the single
// SAFEUpdate activity type with a changesMade string that names the operation.
// The service never throws.
const { logActivityFromReq } = require('../services/activityLogService');

// Issue #1161/#1162: stripTenancyFields (the write-side counterpart to the
// ownership checks — "may this caller change which company owns this record?")
// is imported from middleware/companyScope rather than defined here. #1161's
// own fix defined it twice, in this file and in the other, which is exactly the
// #984/#1148 drift shape: a correction to one copy would not reach the other.


// Issue #1007/#1008: this file used to define its own
// `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const ADMIN_ROLES = PLATFORM_ROLES;

/**
 * Issue #898: the three SAFE conversion handlers were the only ones in this
 * file with no ownership check at all — every other handler either calls
 * assertCompanyOwnership on the resolved record or compares the requested
 * company to the caller's (see getCompanySAFEs and getCompanySummary).
 *
 * This confirms a caller may act on a company they named in the URL. Admins may
 * target any company; everyone else only their own. A caller with no company
 * scope is refused outright rather than treated as a wildcard.
 *
 * Returns true when allowed; otherwise the response has already been sent.
 */
function assertRequestedCompany(req, res, requestedCompanyId) {
  if (ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase())) {
    return true;
  }

  const callerCompanyId = req.user?.companyId;
  if (!callerCompanyId) {
    res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    return false;
  }

  if (requestedCompanyId && requestedCompanyId !== 'default'
      && requestedCompanyId !== callerCompanyId) {
    res.status(403).json({
      success: false,
      error: 'Access denied: resource belongs to another company'
    });
    return false;
  }

  return true;
}

/**
 * Issue #1771: `conversion/create` carries THREE caller-supplied identifiers
 * and #898 validated one.
 *
 * `shareClassId` and `fundingRoundId` were stored verbatim on every
 * SAFEConversion row and then copied onto the SAFE's permanent conversion
 * record by `SAFE.recordConversion` at execution. So an id belonging to
 * another company — or to no record at all — became the durable statement of
 * WHAT EQUITY a SAFE converted into, on a cap table, with nothing downstream
 * joining it back to validate it. Both fields are `required: true` in
 * models/SAFEConversion.js (:18, :65), so the schema asserted they matter while
 * nothing checked what they pointed at.
 *
 * THREE THINGS THAT MAKE THE OBVIOUS IMPLEMENTATION WRONG, each verified
 * rather than assumed:
 *
 * 1. GO THROUGH THE MODEL, NOT THE ADAPTER. models/ShareClass.js:111 resolves
 *    to `tableName: 'securities'` — NOT `share_classes`. A
 *    `databaseAdapter.findOne('ShareClass', …)` would route through the
 *    adapter's own table mapping and can read a different table than the live
 *    API writes, which is #1026's entire complaint. Validating against the
 *    wrong table would reject legitimate ids — a confidentiality fix becoming
 *    an availability bug (#1146).
 *
 * 2. `ShareClass.findByShareClassId` DOES NOT CARRY THE #1398 SHARED-TABLE
 *    GUARD that its sibling `findByCompany` does. `findByCompany` wraps its
 *    result in `onlyShareClasses(...)` because `companyId` alone also matches
 *    SAFE, SAFEConversion and equity-plan rows in that shared table;
 *    `findByShareClassId` is a bare `findOne({ shareClassId })`. So a truthy
 *    result is NOT proof a share class was found, and a validation built on
 *    truthiness alone would happily "confirm" a shareClassId that is really a
 *    SAFE. Hence the explicit `row.shareClassId` assertion below — the #1636
 *    family's lesson.
 *
 * 3. TENANCY VIA `isCompanyScopeSatisfied` (#984), not a field comparison, so
 *    it inherits the #970 alias list and the deny-when-tenancy-is-undeterminable
 *    rule. A share class row with no determinable company is refused, not
 *    allowed — the correct direction when the consequence is a wrong cap-table
 *    entry.
 *
 *    NOTE the deliberate omission: it is called with `{ companyId }` and NO
 *    `role`. `isCompanyScopeSatisfied` short-circuits to `true` for a platform
 *    role (companyScope.js:312), which is right for an AUTHORIZATION check and
 *    wrong for this one. This is a CONSISTENCY check — "does this id name a
 *    share class belonging to the company these conversions are being filed
 *    under?" — and that question has the same answer regardless of who is
 *    asking. Passing the real role would let a super_admin store a
 *    shareClassId from a different company than the conversions it stamps,
 *    which is the exact corruption being fixed, merely by a more privileged
 *    caller. #898 already decided WHO may write to this company via
 *    assertRequestedCompany above; these two checks decide WHETHER THE PAYLOAD
 *    IS COHERENT, and the `companyId` they compare against is the one #898
 *    just authorised — so an admin legitimately targeting another company
 *    validates against THAT company, not their own.
 *
 * 400 rather than 403/404: unlike the record-ownership checks elsewhere in this
 * file, these ids are *inputs to a write the caller is otherwise entitled to
 * make*, so the honest answer is "that id is not valid for this company"
 * — the same shape as the `roundTerms` validation beside it. Both failures are
 * reported identically so a foreign id is not distinguishable from a
 * nonexistent one.
 *
 * Returns true when allowed; otherwise the response has already been sent.
 */
async function assertShareClassInCompany(req, res, shareClassId, companyId) {
  if (!shareClassId) {
    res.status(400).json({ success: false, error: 'shareClassId is required' });
    return false;
  }

  const row = await ShareClass.findByShareClassId(shareClassId);

  // See (2) above: `findByShareClassId` has no `_type`/shape guard, so confirm
  // this is actually a share class and not a SAFE sharing the table.
  if (!row || !row.shareClassId) {
    res.status(400).json({
      success: false,
      error: 'shareClassId is not a valid share class for this company'
    });
    return false;
  }

  if (!isCompanyScopeSatisfied(row, { companyId })) {
    res.status(400).json({
      success: false,
      error: 'shareClassId is not a valid share class for this company'
    });
    return false;
  }

  return true;
}

/**
 * Issue #1771: the `fundingRoundId` half. See assertShareClassInCompany above
 * for the reasoning; this one differs in two ways worth naming.
 *
 * `FundraisingRound.findByRoundId` DOES filter `_type: 'fundraising_round'`
 * (models/FundraisingRoundModel.js:294), so it needs no shape assertion of its
 * own — stated explicitly because the asymmetry with ShareClass above looks
 * like an oversight otherwise.
 *
 * This id is ALSO the grouping key that four currently-dead round-level
 * functions use as a cross-tenant selector (`findByFundingRound`,
 * `getPendingForRound`, `approveRoundConversions`, `executeRoundConversions` —
 * none of which filters by company, and none of which has a caller). Validating
 * it here means a caller cannot pre-position rows under a foreign round key
 * against the day that workflow is wired up. Those four still need scoping in
 * their own right; that is a decision about an unfinished feature and is left
 * on the issue rather than taken here.
 */
async function assertFundingRoundInCompany(req, res, fundingRoundId, companyId) {
  if (!fundingRoundId) {
    res.status(400).json({ success: false, error: 'fundingRoundId is required' });
    return false;
  }

  const row = await FundraisingRound.findByRoundId(fundingRoundId);

  if (!row) {
    res.status(400).json({
      success: false,
      error: 'fundingRoundId is not a valid funding round for this company'
    });
    return false;
  }

  if (!isCompanyScopeSatisfied(row, { companyId })) {
    res.status(400).json({
      success: false,
      error: 'fundingRoundId is not a valid funding round for this company'
    });
    return false;
  }

  return true;
}

/**
 * Resolve a SAFE lookup ID — tries the business `safeId` first, then falls
 * back to the row's internal id.
 *
 * Issue #1353: the fallback was `findOne({ _id: id })`, which resolves
 * NOTHING. ZeroDB rows carry `row_id`, not `_id` (#1178), and
 * `databaseAdapter.findOne` passes its filter straight through to ZeroDB — so
 * that lookup filtered on a column that does not exist. The doc comment
 * already claimed "falls back to _id/row_id"; the code only ever attempted
 * the half that cannot work.
 *
 * `findById` is the method that does what the comment described: the adapter's
 * `_resolveById` tries `_id`, then `row_id`, then the model's business-id
 * field (`SAFE: 'safeId'` is in its map), with an exact-match post-filter
 * because ZeroDB substring-matches string fields (#979).
 *
 * Effect of the bug: every SAFE endpoint reached by row_id 404'd for every
 * caller — updateStatus, sendSAFE, markFunded, cancelSAFE, getSAFE,
 * updateSAFE and deleteSAFE all route through here. `1a2cfd7a` ("SAFE lookups
 * resolve by both safeId and _id to prevent 404s") introduced the dead
 * fallback and left tests/safeStatusTransition.test.js red asserting
 * `findById`. #1353 proposed aligning that fixture to the code as test debt;
 * the fixture was right and the code had regressed away from it, so aligning
 * it would have pinned a fallback that can never fire.
 *
 * Resolution is about how a record is REACHED, not who may reach it. Every
 * caller still goes through the ownership check at its own call site, and
 * tests/security/safeResolveById.test.js asserts a row_id-resolved SAFE
 * belonging to another company is still refused — widening a lookup is how
 * #1142 quietly became an access change.
 */
async function resolveSafe(id) {
  const safe = await SAFE.findOne({ safeId: id });
  if (safe) return safe;

  // Throw-safe, and tolerant of a model (or test double) that does not expose
  // `findById`. Not defensive dressing: tests/unit/controllers/safeController's
  // SAFE mock declares `findOne` but not `findById`, so an unguarded call made
  // `getSAFE: should return 404` answer 500 instead. The same guard, for the
  // same reason, is in middleware/spvAccessMiddleware's `resolveSPVRecord`
  // (#1344) — a boundary that answers 500 where it should answer 404 is a
  // boundary whose tests have stopped checking it, which is how a resolution
  // change silently becomes an error-handling regression.
  if (typeof SAFE.findById === 'function') {
    const byRowId = await Promise.resolve(SAFE.findById(id)).catch(() => null);
    if (byRowId) return byRowId;
  }

  // Issue #2224: a SAFE created via POST /securities lives only in the
  // security_issuances store and has no row in the native SAFE table, so the
  // lookups above miss it and the detail endpoint 404'd a SAFE that the
  // Securities page shows. Fall back to that store, addressed either by the
  // synthetic id the list projects (`safe_iss_<issuanceId>`) or by the raw
  // issuanceId. Returned already projected into the SAFE shape so getSAFE's
  // ownership check and projectSafe see the same fields as a native SAFE.
  const issuanceId = id && id.startsWith('safe_iss_') ? id.slice('safe_iss_'.length) : id;
  try {
    const issuance = await SecurityIssuance.findOne({ issuanceId, securityType: 'safe' });
    if (issuance) return projectIssuanceAsSafe(issuance);
  } catch (err) {
    // Fall through to null — a second-store read failure must not turn a
    // legitimate 404 into a 500 (the #1146 availability rule).
  }
  return null;
}

/**
 * Issue #1550: the business id a WRITE must be keyed on, taken from the record
 * `resolveSafe` actually found rather than from the URL.
 *
 * THE BUG. `resolveSafe` reaches a SAFE by `safeId` OR by `row_id` (above).
 * Six handlers then handed the raw URL param to the write — `updateSAFE`
 * (`updateOne({ safeId }, …)`), `sendSAFE`/`markFunded`/`cancelSAFE`
 * (`transitionTo(safeId, …)`), and both signature handlers
 * (`addInvestorSignature`/`addCompanySignature(safeId, …)`). So on the row_id
 * path the write was keyed on a row_id, and the read and the write disagreed
 * about what identifies the record.
 *
 * `models/SAFE.js`'s `transitionTo`, `addInvestorSignature` and
 * `addCompanySignature` each do their OWN `findOne({ safeId })` and
 * `throw new Error('SAFE not found')` on a miss, and all six handlers map a
 * throw to 400. That is why this presented as a 400 "SAFE not found" on a SAFE
 * that demonstrably existed, one layer below the guard everyone was reading:
 * ownership passed, `canTransitionTo` passed (both read the correctly-resolved
 * record), then the write re-looked-up by the wrong key and threw. #905's QA
 * pass was right that `canTransitionTo('draft','cancelled')` returns true and
 * so could not explain the 400 — and #953's 400 was unreproducible for three
 * agents because it fires only when the SAFE is ADDRESSED by row_id, a
 * data-shape repro rather than a request-shape one.
 *
 * `updateStatus` was the only handler already doing this (its inline
 * `safe.safeId || safeId`). Extracted to one definition rather than copied into
 * six more call sites: this file carries three separate notes (#984/#1148/#1161)
 * about duplicated logic where a correction to one copy never reached the
 * others, and six copies of an id-derivation rule is exactly that shape.
 *
 * Lookup-key change only, never an access change: every caller is already past
 * `assertCompanyOwnership` on the resolved record before this is used.
 */
function writeKeyFor(safe, fallbackId) {
  return safe?.safeId || fallbackId;
}

/**
 * Normalize safeType to use hyphen-format regardless of how it was stored in DB.
 * Handles legacy underscore variants (e.g. "post_money" -> "post-money").
 */
function normalizeSafeType(safe) {
  if (!safe || !safe.safeType) return safe;
  const typeMap = {
    post_money: 'post-money',
    pre_money: 'pre-money'
  };
  return {
    ...safe,
    safeType: typeMap[safe.safeType] || safe.safeType
  };
}

/**
 * Issue #905: ONE projection for a SAFE, shared by the list and the detail
 * endpoint.
 *
 * THE BUG. `getCompanySAFEs` backfilled `issueDate` from `createdAt` inline;
 * `getSAFE` did not. So for every SAFE created through the "New SAFE" form —
 * which sets no explicit issueDate — the list showed a date and the detail
 * served `issueDate: undefined`. #905's "Date renders as a dash on the detail
 * view" is therefore a real backend inconsistency, not a frontend mapping bug:
 * there was nothing for the frontend to map.
 *
 * Centralised rather than copied into the second handler. Two endpoints
 * serving the same record through two projections is exactly how this drifted,
 * and the next consumer would inherit the same trap.
 * tests/unit/controllers/safeDetailShapeParity.test.js asserts the two agree on
 * the SAME row, not merely that each is individually plausible.
 *
 * `issueDate` is NOT invented when there is nothing to derive it from. Falling
 * back to `new Date()` would date a legal instrument to whenever someone
 * happened to open the page, which is worse than rendering a dash.
 */
function projectSafe(safe) {
  if (!safe || typeof safe !== 'object') return safe;

  const normalized = normalizeSafeType(safe);
  if (!normalized.issueDate && normalized.createdAt) {
    return { ...normalized, issueDate: normalized.createdAt };
  }
  return normalized;
}

/**
 * Issue #2224: map a security_issuances issuance status onto a SAFE status.
 *
 * The two stores use different status vocabularies:
 *   security_issuances: pending | issued | cancelled | transferred | exercised | converted
 *   SAFE:               draft | sent | fully_signed | funded | converted | cancelled | expired
 *
 * The mapping keeps an unfunded/unconverted issuance OPEN so it is counted,
 * not silently dropped. cap_table_summary (packages/opencap-mcp) counts
 * `status === 'open' || status === 'draft'` as openSafes, and getCompanySummary
 * buckets by status — a `pending`/`issued` SAFE must land on a status those
 * readers treat as outstanding. `converted`/`cancelled` carry straight across
 * because both vocabularies share those terminal words.
 */
const ISSUANCE_TO_SAFE_STATUS = {
  pending: 'draft',
  issued: 'sent',
  cancelled: 'cancelled',
  converted: 'converted',
  // transferred/exercised have no SAFE analogue; treat as still-open rather
  // than inventing a terminal state that would hide them from the count.
  transferred: 'sent',
  exercised: 'sent'
};

/**
 * Issue #2224: project a security_issuances SAFE row into the SAFE shape the
 * SAFE Notes UI and cap_table_summary consume. Field names differ between the
 * two tables, so this is the single place the translation lives — any reader
 * that unions the two stores goes through here, so the shape cannot drift the
 * way #984/#1148 warn about.
 *
 * The synthetic `safeId` is derived from the issuanceId (never minted fresh),
 * so the same issuance always projects to the same id and getSAFE('iss_...')
 * and the list agree. `_source` records provenance so a caller can tell a
 * unioned issuance from a native SAFE without guessing from id prefixes.
 */
function projectIssuanceAsSafe(issuance) {
  if (!issuance || typeof issuance !== 'object') return null;
  const amount = numericField(
    issuance.investmentAmount != null ? issuance.investmentAmount : issuance.totalConsideration
  );
  return projectSafe({
    safeId: issuance.safeId || `safe_iss_${issuance.issuanceId}`,
    issuanceId: issuance.issuanceId,
    companyId: issuance.companyId,
    investorId: issuance.stakeholderId || null,
    investorName: issuance.stakeholderName || issuance.investorName || null,
    investmentAmount: amount,
    status: ISSUANCE_TO_SAFE_STATUS[issuance.status] || 'draft',
    issueDate: issuance.issuanceDate || issuance.createdAt,
    createdAt: issuance.createdAt,
    updatedAt: issuance.updatedAt,
    notes: issuance.notes,
    // Carry the original issuance status through for any reader that wants it,
    // and flag the provenance of this row.
    issuanceStatus: issuance.status,
    _source: 'security_issuances'
  });
}

/**
 * Issue #2224: read SAFE-type rows out of the security_issuances store for a
 * company, already projected into the SAFE shape. Returns [] on any read
 * failure rather than throwing — a SAFE created the native way must still list
 * even if the second store is unreachable (the #1146 availability rule: a
 * read-union must degrade to the primary store, never 500 the whole page).
 */
async function fetchIssuanceSafes(companyId) {
  if (!companyId) return [];
  try {
    const rows = await SecurityIssuance.find({ companyId, securityType: 'safe' });
    return (Array.isArray(rows) ? rows : [])
      .map(projectIssuanceAsSafe)
      .filter(Boolean);
  } catch (err) {
    return [];
  }
}

// Create a new SAFE
exports.createSAFE = async (req, res) => {
  try {
    const {
      companyId,
      investorId,
      investorName,
      investorEmail,
      investorType,
      investmentAmount,
      currency,
      safeType,
      valuationCap,
      discountRate,
      proRataRights,
      expiresAt,
      issueDate,
      notes,
      tags,
      metadata
    } = req.body;

    const userId = req.user?._id || req.user?.userId;
    // Issue #1126: the body value won, so a SAFE could be created inside
    // another company — a financial instrument on their cap table.
    const resolvedCompanyId = resolveTargetCompanyId(req);
    if (!resolvedCompanyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }
    const safe = await SAFE.create({
      companyId: resolvedCompanyId,
      investorId,
      investorName,
      investorEmail,
      investorType,
      investmentAmount,
      currency,
      safeType,
      valuationCap,
      discountRate,
      proRataRights,
      expiresAt,
      issueDate: issueDate || new Date().toISOString(),
      notes,
      tags,
      metadata,
      createdBy: userId,
      statusHistory: [{
        status: 'draft',
        changedAt: new Date(),
        changedBy: userId,
        reason: 'SAFE created'
      }]
    });

    // Issue #2229: record the create on the success path only.
    const createdId = safe?.safeId || safe?.row_id || safe?._id;
    await logActivityFromReq(req, {
      activityType: 'SAFEUpdate',
      changesMade: `Created SAFE for ${investorName || investorId || createdId || ''}`.trim(),
      relatedObjects: createdId ? [createdId] : [],
    });

    res.status(201).json({
      success: true,
      data: safe
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Get all SAFEs for a company
exports.getCompanySAFEs = async (req, res) => {
  try {
    const { companyId: requestedCompanyId } = req.params;
    const { status, page = 1, limit = 20 } = req.query;

    // Issue #1175: this was `ADMIN_ROLES.has(req.user?.role)` — a raw .has()
    // with no case normalisation. Roles arrive from a DB user record rather
    // than a normalised enum, and PLATFORM_ROLES holds lowercase members only,
    // so a stored 'Super_Admin' or 'SUPER_ADMIN' resolved to isAdmin=false and
    // a legitimate platform operator was DENIED. It fails closed, so this is a
    // functional regression rather than a leak — but it locks real operators
    // out, which is exactly how #1252 presented.
    //
    // isPlatformRole normalises centrally, and was ALREADY imported in this
    // file and called nowhere. That is the lesson: the shared helper existing
    // is not the same as it being used.
    const isAdmin = isPlatformRole(req.user?.role);

    // 'default' / missing means "use the caller's own company" — never "all companies".
    // Only an admin-tier caller may request another company's SAFEs explicitly.
    let companyId;
    if (!requestedCompanyId || requestedCompanyId === 'default') {
      companyId = req.user?.companyId;
    } else if (requestedCompanyId === req.user?.companyId || isAdmin) {
      companyId = requestedCompanyId;
    } else {
      return res.status(403).json({
        success: false,
        error: 'Access denied: resource belongs to another company'
      });
    }

    // A falsy companyId must mean "return nothing" — an empty filter here
    // produced an unconstrained read across every company (see #834).
    if (!companyId) {
      return res.json({
        success: true,
        data: [],
        pagination: { page: parseInt(page), limit: parseInt(limit), total: 0, pages: 0 }
      });
    }

    const query = { companyId };
    if (status) query.status = status;

    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);

    // Issue #1701: the `limit * 3` over-fetch and the `filter(s => s.safeId)`
    // that used to sit here are gone — `models/SAFE.js` now discriminates row
    // type itself, so every caller gets it, not just this one.
    //
    // Both halves of the old workaround were wrong, which is why it is removed
    // rather than kept alongside the model guard (keeping both would be
    // #1682's double-fix shape):
    //
    //  - `s.safeId` is not a discriminator. `SAFEConversion.safeId` is
    //    `required` — it names the SAFE a conversion converts — so conversion
    //    rows passed this filter and were served as SAFEs, carrying the
    //    CONVERSION's `investmentAmount`. Reproduced in #1701.
    //  - `limit * 3` is a guess, not a bound: it silently truncates the page
    //    the moment foreign rows outnumber twice the page size, and the
    //    truncation is indistinguishable from "no more SAFEs".
    const safes = await SAFE.find(query, {
      sort: { createdAt: -1 },
      skip: (pageNum - 1) * limitNum,
      limit: limitNum
    });

    // Normalize each SAFE: ensure issueDate is present (fallback to createdAt)
    // #905: the issueDate backfill that used to live inline here now lives in
    // projectSafe, so the detail endpoint gets it too and the two cannot drift.
    const nativeSafes = safes.map(projectSafe);

    // Issue #2224: union in the SAFEs that live in the security_issuances store
    // (created via POST /securities). Projected into the SAFE shape and filtered
    // by the same `status` the caller asked for, so a SAFE is visible on the
    // SAFE Notes page regardless of which endpoint created it. The native-store
    // pagination is left as-is; the unioned rows are appended, which is the
    // conservative choice while the issuance store is the smaller of the two —
    // see the issue for why a cross-store cursor is deliberately out of scope.
    const issuanceSafes = (await fetchIssuanceSafes(companyId))
      .filter(s => !status || s.status === status);

    const normalizedSafes = [...nativeSafes, ...issuanceSafes];
    const total = normalizedSafes.length;

    res.json({
      success: true,
      data: normalizedSafes,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum)
      }
    });
  } catch (error) {
    // ZeroDB may return 422 if the table filter is rejected (e.g., schema mismatch);
    // treat as empty list so the frontend page loads gracefully
    const status = error?.response?.status;
    if (status === 422 || status === 429) {
      return res.json({
        success: true,
        data: [],
        pagination: { page: 1, limit: 20, total: 0, pages: 0 }
      });
    }
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Get a single SAFE
exports.getSAFE = async (req, res) => {
  try {
    const { safeId } = req.params;

    const safe = await resolveSafe(safeId);

    if (!safe) {
      return res.status(404).json({
        success: false,
        error: 'SAFE not found'
      });
    }
    if (!assertCompanyOwnership(req, res, safe)) return;

    res.json({
      success: true,
      // #905: projectSafe, not normalizeSafeType — the detail endpoint was
      // missing the issueDate backfill the list already applied.
      data: projectSafe(safe)
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Update a SAFE
exports.updateSAFE = async (req, res) => {
  try {
    const { safeId } = req.params;
    // Issue #1162: was `{ ...req.body }`, so companyId survived into the
    // update and the SAFE could be moved onto another company's cap table.
    const updates = stripTenancyFields(req.body, req.user);

    const safe = await resolveSafe(safeId);
    if (!safe) {
      return res.status(404).json({
        success: false,
        error: 'SAFE not found'
      });
    }
    if (!assertCompanyOwnership(req, res, safe)) return;

    // Only allow updates in draft status
    if (safe.status !== 'draft') {
      return res.status(400).json({
        success: false,
        error: 'Can only update SAFEs in draft status'
      });
    }

    // Prevent status changes through this endpoint — return an explicit error
    // instead of silently dropping the field (fixes #554)
    if (updates.status !== undefined) {
      return res.status(400).json({
        success: false,
        error: 'Status cannot be changed via PUT. Use PATCH /api/v1/safes/:id/status for status transitions.'
      });
    }
    delete updates.statusHistory;

    updates.updatedBy = req.user?._id || req.user?.userId;

    const result = await SAFE.updateOne(
      { safeId: writeKeyFor(safe, safeId) },
      { $set: updates }
    );

    // Issue #1550: the result was discarded, so an update that matched no row
    // still answered 200 — with the re-read, UNCHANGED record as `data`. That
    // made this the worst of the six handlers: the other five at least failed
    // loudly (a misleading 400), whereas this one showed the user a save that
    // silently did not happen and handed back stale values as confirmation.
    //
    // Same false-200 shape as #1452 (findByIdAndUpdate) and #905 (the delete
    // path): a false 404 makes a caller retry, a false 200 tells them the write
    // landed and they stop looking.
    //
    // Only treated as a miss when the store actually reports one. A model or
    // test double that returns nothing meaningful must not be read as failure —
    // inferring "no match" from an absent count would turn every such caller
    // into a spurious 404, which is the #1142 false-404 trap in reverse.
    const reportedNoMatch = result
      && (result.matchedCount === 0 || result.modifiedCount === 0)
      && result.upsertedCount !== 1;
    if (reportedNoMatch) {
      return res.status(404).json({
        success: false,
        error: 'SAFE not found'
      });
    }

    const updatedSafe = await resolveSafe(safeId);

    // Issue #2229: record the update on the success path only.
    const updatedId = safe?.safeId || safeId;
    await logActivityFromReq(req, {
      activityType: 'SAFEUpdate',
      changesMade: `Updated SAFE ${safe?.investorName || updatedId || ''}`.trim(),
      relatedObjects: updatedId ? [updatedId] : [],
    });

    res.json({
      success: true,
      data: updatedSafe
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Update SAFE status via validated transition (fixes #554, #561)
exports.updateStatus = async (req, res) => {
  try {
    const { safeId } = req.params;
    const { status, reason } = req.body;

    if (!status) {
      return res.status(400).json({
        success: false,
        error: 'status is required'
      });
    }

    const safe = await resolveSafe(safeId);
    if (!safe) {
      return res.status(404).json({
        success: false,
        error: 'SAFE not found'
      });
    }
    if (!assertCompanyOwnership(req, res, safe)) return;

    const currentSafeId = writeKeyFor(safe, safeId);

    // Valid transitions map — mirrors the one in models/SAFE.js
    const validTransitions = {
      draft: ['sent', 'cancelled'],
      sent: ['fully_signed', 'cancelled', 'expired'],
      fully_signed: ['funded', 'cancelled'],
      funded: ['converted', 'cancelled'],
      converted: [],
      cancelled: [],
      expired: []
    };

    if (!SAFE.canTransitionTo(safe.status, status)) {
      const allowed = validTransitions[safe.status] || [];
      return res.status(400).json({
        success: false,
        error: `Cannot transition from '${safe.status}' to '${status}'. Allowed transitions: ${
          allowed.length ? allowed.join(', ') : 'none (terminal state)'
        }`
      });
    }

    const userId = req.user?._id || req.user?.userId;
    const updatedSafe = await SAFE.transitionTo(
      currentSafeId,
      status,
      userId,
      reason || `Status changed to ${status}`
    );

    // Issue #2229: record the status transition on the success path only.
    await logActivityFromReq(req, {
      activityType: 'SAFEUpdate',
      changesMade: `Updated SAFE ${currentSafeId} status to ${status}`,
      relatedObjects: currentSafeId ? [currentSafeId] : [],
    });

    res.json({
      success: true,
      data: normalizeSafeType(updatedSafe)
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Send SAFE for signatures
exports.sendSAFE = async (req, res) => {
  try {
    const { safeId } = req.params;
    const { message } = req.body;

    const safe = await resolveSafe(safeId);

    if (!safe) {
      return res.status(404).json({
        success: false,
        error: 'SAFE not found'
      });
    }
    if (!assertCompanyOwnership(req, res, safe)) return;

    if (!SAFE.canTransitionTo(safe.status, 'sent')) {
      return res.status(400).json({
        success: false,
        error: `Cannot send SAFE in ${safe.status} status`
      });
    }

    // Create signature request
    const signatureRequest = await SignatureRequest.create({
      documentType: 'safe',
      documentId: safe._id,
      documentModel: 'SAFE',
      companyId: safe.companyId,
      title: `SAFE Agreement - ${safe.investorName}`,
      message,
      signers: [
        {
          name: safe.investorName,
          email: safe.investorEmail,
          role: 'investor',
          order: 1
        },
        {
          signerId: req.user._id,
          name: req.user.displayName || `${req.user.firstName} ${req.user.lastName}`,
          email: req.user.email,
          role: 'company_representative',
          order: 2
        }
      ],
      createdBy: req.user._id
    });

    // Issue #1744: was `signatureRequest._id`. `SignatureRequest.send` resolves
    // by the BUSINESS id — `findOne({ requestId })`, throwing
    // 'Signature request not found' on a miss (models/SignatureRequest.js:335-338)
    // — and the two ids are minted by different functions into different
    // formats, so they can never coincide:
    //
    //   requestId  generateRequestId()           `sig_${uuidv4()}`
    //   _id        ZeroDBModel._generateId()     bare uuidv4()
    //
    // Note this is NOT the "ZeroDB rows have no _id" case (#1700/#1650):
    // `ZeroDBModel.create` genuinely returns an `_id` (:407, read back at
    // :424). The `_id` was present and populated — it was simply not the field
    // the callee looks up. A row_id-vs-_id sweep does not catch this shape,
    // which is worth knowing because it is the second id mismatch in this file
    // to present as an unexplainable 400 (#953, then #1560).
    //
    // #1560 fixed this handler's SAFE-side key on the line BELOW and left this
    // line alone, so the 400 moved one layer earlier rather than going away.
    //
    // The ordering is why this was worse than a failed request: `create` above
    // SUCCEEDS, so every attempt wrote another signature request that stayed
    // in 'draft' with no signer ever emailed, and the SAFE's own transition on
    // the next line never ran. One orphaned draft per retry, no email, and a
    // 400 naming a record the handler had just created.
    await SignatureRequest.send(signatureRequest.requestId, req.user._id);

    // Update SAFE status
    const updatedSafe = await SAFE.transitionTo(writeKeyFor(safe, safeId), 'sent', req.user._id, 'Sent for signatures');

    res.json({
      success: true,
      data: {
        safe: updatedSafe,
        signatureRequest
      }
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Record investor signature
exports.recordInvestorSignature = async (req, res) => {
  try {
    const { safeId } = req.params;
    const { signatureData, signerName, signerEmail, signerTitle } = req.body;

    const safe = await resolveSafe(safeId);
    if (!safe) {
      return res.status(404).json({
        success: false,
        error: 'SAFE not found'
      });
    }
    if (!assertCompanyOwnership(req, res, safe)) return;

    const updatedSafe = await SAFE.addInvestorSignature(writeKeyFor(safe, safeId), {
      signerName,
      signerEmail,
      signerTitle,
      signatureData,
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    }, req.user?._id);

    res.json({
      success: true,
      data: updatedSafe
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Record company signature
exports.recordCompanySignature = async (req, res) => {
  try {
    const { safeId } = req.params;
    const { signatureData, signerName, signerEmail, signerTitle } = req.body;

    const safe = await resolveSafe(safeId);
    if (!safe) {
      return res.status(404).json({
        success: false,
        error: 'SAFE not found'
      });
    }
    if (!assertCompanyOwnership(req, res, safe)) return;

    const updatedSafe = await SAFE.addCompanySignature(writeKeyFor(safe, safeId), {
      signerId: req.user._id,
      signerName: signerName || req.user.displayName,
      signerEmail: signerEmail || req.user.email,
      signerTitle,
      signatureData,
      ipAddress: req.ip,
      userAgent: req.get('User-Agent')
    }, req.user._id);

    res.json({
      success: true,
      data: updatedSafe
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Mark SAFE as funded
exports.markFunded = async (req, res) => {
  try {
    const { safeId } = req.params;
    const { fundedAmount, fundedDate, notes } = req.body;

    const safe = await resolveSafe(safeId);
    if (!safe) {
      return res.status(404).json({
        success: false,
        error: 'SAFE not found'
      });
    }
    if (!assertCompanyOwnership(req, res, safe)) return;

    if (!SAFE.canTransitionTo(safe.status, 'funded')) {
      return res.status(400).json({
        success: false,
        error: `Cannot mark as funded from ${safe.status} status`
      });
    }

    // Issue #2091: this payload was passed as `transitionTo`'s FIFTH argument
    // (`metadata`) rather than its sixth (`extraFields`). The two go to
    // different places (models/SAFE.js): `metadata` is embedded in the appended
    // `statusHistory` entry, while only `extraFields` becomes row fields. So
    // `fundedAmount` and `fundedDate` were accepted from the body,
    // acknowledged with a 200, and stored nowhere readable — a grep for either
    // name across controllers/, services/, models/ and routes/ returned only
    // these three lines, because no reader can exist for a field that has
    // never been written.
    //
    // A SLIP, not a design choice: the sibling call site gets it right and
    // says so — `controllers/mercuryController.js:539-545` passes `{}` for
    // metadata and `{ fundingVerification }` for extraFields. This was the
    // only payload-carrying caller using the wrong slot.
    //
    // ON THE `||` FALLBACKS, kept in spirit but not in spelling. While the
    // payload was discarded they were inert; now they persist. Falling back to
    // the committed `investmentAmount` is right for the common case where the
    // full amount arrives and the caller sends no figure. But `||` is a
    // TRUTHINESS test, so a deliberate `fundedAmount: 0` — a wire that failed,
    // or a placeholder — would have silently recorded the FULL commitment as
    // received. That is the worst direction for a money field to fail in, so
    // the test is presence, not truthiness (#1565).
    //
    // A NON-NUMERIC amount is REFUSED rather than coerced. This is a write to
    // a funding record, and `Number('')` and `Number(null)` are both 0
    // (#1973), so coercing would persist a confident $0 received against a
    // real commitment. `utils/numericField` is explicitly not for this — its
    // own docblock calls itself a read-side adaptation, "not a substitute for
    // rejecting bad input". Read side coerces; write side refuses.
    let resolvedFundedAmount;
    if (fundedAmount === undefined || fundedAmount === null || fundedAmount === '') {
      resolvedFundedAmount = safe.investmentAmount;
    } else if (typeof fundedAmount === 'number' && Number.isFinite(fundedAmount)) {
      resolvedFundedAmount = fundedAmount;
    } else if (typeof fundedAmount === 'string' && fundedAmount.trim() !== ''
               && Number.isFinite(Number(fundedAmount.trim()))) {
      // A form legitimately posts "25000"; stored coerced, so the row does not
      // carry a string in a declared-numeric money field (#1220/#1772).
      resolvedFundedAmount = Number(fundedAmount.trim());
    } else {
      return res.status(400).json({
        success: false,
        error: 'fundedAmount must be a number'
      });
    }

    if (resolvedFundedAmount < 0) {
      return res.status(400).json({
        success: false,
        error: 'fundedAmount cannot be negative'
      });
    }

    // Issue #2091: an explicit `fundedDate` now also sets `fundedAt`, which is
    // what `services/ocfExportService.js` reads as the OCF transaction date.
    // The slot fix ALONE would have stored `fundedDate` on the row and still
    // exported the CONFIRMATION date, leaving a backdated or late-confirmed
    // wire misdated in the filing — so this half is load-bearing, not tidying.
    // `transitionTo` now respects a caller-supplied timestamp instead of
    // clobbering it.
    //
    // With no date supplied, `fundedAt` is left to `transitionTo`'s auto-stamp
    // rather than set here, so the model stays the single place that decides
    // what "now" means for a transition.
    const extraFields = { fundedAmount: resolvedFundedAmount };
    if (fundedDate !== undefined && fundedDate !== null && fundedDate !== '') {
      const parsed = new Date(fundedDate);
      if (Number.isNaN(parsed.getTime())) {
        return res.status(400).json({
          success: false,
          error: 'fundedDate is not a valid date'
        });
      }
      extraFields.fundedDate = parsed.toISOString();
      extraFields.fundedAt = parsed.toISOString();
    }

    const updatedSafe = await SAFE.transitionTo(
      writeKeyFor(safe, safeId),
      'funded',
      req.user._id,
      notes || 'Investment received',
      {},
      extraFields
    );

    res.json({
      success: true,
      data: updatedSafe
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

/**
 * Issue #905 (bug 2): a filter that addresses the SAFE that `resolveSafe`
 * actually found, rather than re-using the raw URL param.
 *
 * THE BUG. `resolveSafe` reaches a SAFE by `safeId` OR, failing that, by ZeroDB
 * `row_id` (the #1353 fallback). `deleteSAFE` then wrote
 * `findOneAndDelete({ safeId })` with the same URL string — so on the row_id
 * path the filter was `{ safeId: '<a row_id>' }`, which matches no row. Nothing
 * was deleted and the handler still answered 200 `{ success: true }`. That is
 * #905's "Delete silently does not persist": the read and the write disagreed
 * about what identifies the record.
 *
 * Deriving the filter from the resolved row closes that gap by construction —
 * there is no second chance to pick the wrong key. `row_id` is preferred when
 * the record carries one because it is ZeroDB's actual primary key and an exact
 * match; the business `safeId` is a prefixed string that ZeroDB
 * substring-matches, the same hazard databaseAdapter.findByIdAndDelete calls
 * out for #964 ("deleting by the raw business id could match more than one
 * row").
 *
 * Note this is a lookup-key change only, never an access change: the caller is
 * already past `assertCompanyOwnership` on the resolved record before this is
 * used. Widening a lookup without that ordering is how #1142 quietly became an
 * access change.
 */
function identityFilterFor(safe, fallbackId) {
  if (safe?.row_id) return { row_id: safe.row_id };
  if (safe?.safeId) return { safeId: safe.safeId };
  return { safeId: fallbackId };
}

// Delete a SAFE (hard delete)
exports.deleteSAFE = async (req, res) => {
  try {
    const { safeId } = req.params;

    const safe = await resolveSafe(safeId);
    if (!safe) {
      return res.status(404).json({ success: false, error: 'SAFE not found' });
    }
    if (!assertCompanyOwnership(req, res, safe)) return;

    const deleted = await SAFE.findOneAndDelete(identityFilterFor(safe, safeId));

    // Issue #905: the result was previously discarded, so a delete that matched
    // no row still reported success. `findOneAndDelete` returns the deleted
    // document, or null when nothing matched (ZeroDBModel: `findOne` then
    // `deleteOne`, returning the doc only if one was found).
    //
    // This is the same false-200 shape the adapter's `findByIdAndDelete` was
    // fixed for: a false 404 on a real record at least makes the caller retry,
    // whereas a false 200 tells them the record is gone and they stop looking.
    // 404 is the honest answer — by the time we get here the record was found
    // and owned, so a no-op delete means it vanished between the two reads.
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'SAFE not found' });
    }

    // Issue #2229: record the delete on the success path only, after the row
    // was actually removed.
    const deletedId = safe?.safeId || safe?.row_id || safeId;
    await logActivityFromReq(req, {
      activityType: 'SAFEUpdate',
      changesMade: `Deleted SAFE ${deletedId || ''}`.trim(),
      relatedObjects: deletedId ? [deletedId] : [],
    });

    res.json({ success: true, message: 'SAFE deleted' });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// Cancel a SAFE
exports.cancelSAFE = async (req, res) => {
  try {
    const { safeId } = req.params;
    const { reason } = req.body;

    const safe = await resolveSafe(safeId);
    if (!safe) {
      return res.status(404).json({
        success: false,
        error: 'SAFE not found'
      });
    }
    if (!assertCompanyOwnership(req, res, safe)) return;

    if (!SAFE.canTransitionTo(safe.status, 'cancelled')) {
      return res.status(400).json({
        success: false,
        error: `Cannot cancel SAFE in ${safe.status} status`
      });
    }

    const updatedSafe = await SAFE.transitionTo(writeKeyFor(safe, safeId), 'cancelled', req.user._id, reason || 'Cancelled');

    res.json({
      success: true,
      data: updatedSafe
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Preview conversion
exports.previewConversion = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { roundTerms } = req.body;

    // Issue #898: without this a founder or manager at Company A could preview
    // Company B's SAFE conversions, which discloses every investor's name,
    // cheque size, discount/cap terms and resulting share count.
    if (!assertRequestedCompany(req, res, companyId)) return undefined;

    if (!roundTerms || !roundTerms.pricePerShare || !roundTerms.fullyDilutedShares) {
      return res.status(400).json({
        success: false,
        error: 'Round terms with pricePerShare and fullyDilutedShares required'
      });
    }

    const preview = await SAFEConversionService.previewRoundConversions(companyId, roundTerms);

    res.json({
      success: true,
      data: preview
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Create conversions for a funding round
exports.createConversions = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { fundingRoundId, roundTerms, shareClassId } = req.body;

    // Issue #898: this is a WRITE — it creates SAFEConversion records against
    // the named company. Unchecked, a caller could manufacture pending
    // conversions inside another company's cap table.
    if (!assertRequestedCompany(req, res, companyId)) return undefined;

    // Issue #1771: #898 proved `companyId`, and the TWO OTHER caller-supplied
    // identifiers in the same body went through unvalidated — neither for
    // tenancy nor for existence. Both are stored verbatim on every
    // SAFEConversion row and then copied onto the SAFE's permanent conversion
    // record by `SAFE.recordConversion` at execution, so a wrong value outlives
    // the conversion row and nothing reconciles it afterwards.
    //
    // `shareClassId` is the field saying WHAT EQUITY was created, on a
    // cap-table write — the one most worth being strict about.
    if (!await assertShareClassInCompany(req, res, shareClassId, companyId)) return undefined;
    if (!await assertFundingRoundInCompany(req, res, fundingRoundId, companyId)) return undefined;

    const result = await SAFEConversionService.createRoundConversions(
      companyId,
      fundingRoundId,
      roundTerms,
      shareClassId,
      req.user._id
    );

    res.status(201).json({
      success: true,
      data: result
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Execute a conversion
exports.executeConversion = async (req, res) => {
  try {
    const { conversionId } = req.params;

    // Issue #898: this is the most consequential gap in the file. The service
    // did a bare SAFEConversion.findOne({ conversionId }) with no company check
    // anywhere in the call chain, then executed — issuing shares, recording the
    // conversion on the SAFE and mutating cap table state. So any founder,
    // manager or admin at ANY company could finalize another company's pending
    // SAFE conversion into real equity by guessing or enumerating a
    // conversionId. That is data corruption, not merely disclosure, and it is
    // not something the affected company could easily undo.
    //
    // Resolve and authorize BEFORE executing — a check after the call would be
    // worthless, the equity would already be issued.
    let existing = await SAFEConversion.findOne({ conversionId });
    if (!existing) existing = await SAFEConversion.findOne({ row_id: conversionId });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Conversion not found' });
    }
    if (!assertCompanyOwnership(req, res, existing)) return undefined;

    const conversion = await SAFEConversionService.executeConversion(
      conversionId,
      req.user._id,
      null,
      // Defence in depth: the service re-looks-up the record, so hand it the
      // company it must match. Admins pass null to keep platform-wide access.
      ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase())
        ? null
        : req.user?.companyId
    );

    res.json({
      success: true,
      data: conversion
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Get company SAFE summary
exports.getCompanySummary = async (req, res) => {
  try {
    const { companyId: requestedCompanyId } = req.params;
    // Issue #1175: same un-normalised .has() as getCompanySAFEs above — see
    // the note there. Two sites in one file, which is why the fix is the shared
    // helper rather than a local toLowerCase() at each.
    const isAdmin = isPlatformRole(req.user?.role);

    if (requestedCompanyId !== req.user?.companyId && !isAdmin) {
      return res.status(403).json({
        success: false,
        error: 'Access denied: resource belongs to another company'
      });
    }
    const companyId = requestedCompanyId;

    const [allResults, totalFunded, pendingConversion, issuanceSafes] = await Promise.all([
      SAFE.find({ companyId }),
      SAFE.getTotalFundedAmount(companyId),
      SAFE.getPendingConversion(companyId),
      // Issue #2224: the security_issuances SAFEs must count in the same summary
      // the SAFE Notes page and cap_table_summary derive their figures from,
      // otherwise the Securities-page SAFEs are missing from the totals.
      fetchIssuanceSafes(companyId)
    ]);

    // Only count records that are actual SAFEs (have a safeId field), then union
    // in the projected security_issuances SAFEs (every one carries a safeId).
    const safes = [...allResults.filter(s => s.safeId), ...issuanceSafes];

    const summary = {
      total: safes.length,
      byStatus: {},
      totalInvestment: 0,
      totalFunded,
      pendingConversionCount: pendingConversion.length,
      // Issue #1950: investmentAmount round-trips as a STRING for real ZeroDB
      // rows (#1220), so `+` concatenated instead of adding here and below.
      pendingConversionAmount: pendingConversion.reduce((sum, s) => sum + numericField(s.investmentAmount), 0)
    };

    for (const safe of safes) {
      summary.byStatus[safe.status] = (summary.byStatus[safe.status] || 0) + 1;
      summary.totalInvestment += numericField(safe.investmentAmount);
    }

    res.json({
      success: true,
      data: summary
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};
