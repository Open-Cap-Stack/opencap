'use strict';

/**
 * Employee Self-Service Controller
 *
 * Phase 3: Employee self-service equity API
 *
 * Every handler resolves ONLY the caller's own records, within the caller's own
 * company. Both halves matter and the second was missing — see #1173 below.
 *
 * This docstring used to read "All endpoints filter by req.user.userId — never
 * return other users' data", which was the #1002 shape: a comment asserting a
 * guarantee the code beneath it did not implement. Three of the four handlers
 * fell back to an unscoped email join that returned other companies' data, and
 * the sentence is exactly what would make a reviewer stop reading.
 *
 * Endpoints:
 *   GET /api/v1/me/equity      — own equity grants with vesting schedule
 *   GET /api/v1/me/documents   — own documents (offer letter, grant agreements)
 *   GET /api/v1/me/valuation   — current 409A price per share + employee share value
 *   GET /api/v1/me/profile     — own user profile
 */

const databaseAdapter = require('../services/databaseAdapter');
const { resourceCompanyId } = require('../middleware/companyScope');
const Valuation409A = require('../models/Valuation409A');
const equityGrantService = require('../services/equityGrantService');
const User = require('../models/User');

/**
 * Issue #1173: resolve the caller's own stakeholder records by email, within
 * their own company only.
 *
 * Commit 6195059 added this email join to fix a real problem (#687: grants are
 * keyed by `employeeId`/`stakeholderId`, not `userId`) and introduced a
 * cross-tenant leak doing it. TWO independent defects, both live on the COMMON
 * path — the join runs whenever the primary `userId` lookup returns zero rows,
 * which the #687 commit message itself describes as the normal case:
 *
 *   1. No company term. `databaseAdapter.find` passes the filter straight to
 *      ZeroDB and injects nothing of its own, so `find('Stakeholder', { email })`
 *      matched that email at EVERY company.
 *
 *   2. ZeroDB substring-matches string fields, and `find()` has no exact-match
 *      post-filter (#979 — only `findById` has one, and it carries a comment
 *      saying so). So the leak did not even require a SHARED email: a caller
 *      at `bo@acme.com` also matched a stakeholder at `turbo@acme.com.au`.
 *      That is a much wider blast radius than "advisors who sit on two cap
 *      tables", and it is why this helper re-asserts exact equality rather
 *      than trusting the filter.
 *
 * Company scope is a PRECONDITION, not one filter term among several: a caller
 * with no company scope gets nothing rather than everything (#970/#1033).
 *
 * @param {string} email - the caller's own email, from their JWT
 * @param {string} companyId - the caller's own company, from their JWT
 * @returns {Promise<string[]>} resolvable stakeholder ids, own company only
 */
async function resolveOwnStakeholderIds(email, companyId) {
  if (!email || !companyId) return [];

  const stakeholders = await databaseAdapter.find('Stakeholder', { email, companyId });

  // The company term is re-asserted through ownCompanyOnly so there is ONE
  // definition of "belongs to my company" in this file reading the #970 alias
  // list, rather than a bare `stk.companyId` here and the alias-aware read
  // below — the drift shape #984 is about, at file scale.
  return ownCompanyOnly(stakeholders, companyId)
    // Email re-asserted rather than trusted, because ZeroDB substring-matches
    // it (#979) and `find()` has no exact-match post-filter (#875).
    .filter(stk => String(stk.email || '').toLowerCase() === String(email).toLowerCase())
    .map(stk => stk._id || stk.row_id || stk.stakeholderId)
    .filter(Boolean);
}

/**
 * Issue #1173: keep only rows belonging to the caller's own company.
 *
 * The secondary lookups join on `employeeId`/`stakeholderId`, which are
 * per-company identifiers with no global uniqueness guarantee, and which ZeroDB
 * substring-matches as well. So scoping the stakeholder resolution above is
 * necessary but NOT sufficient — the rows it leads to are re-checked here
 * rather than inherited as trusted.
 *
 * Reads tenancy via `resourceCompanyId`, NOT a bare `row.companyId`. That is
 * load-bearing here, not defensive habit: `documentController` writes document
 * tenancy to `ownerCompany` (see its createDocument and getGeneralAnalytics),
 * so a bare `companyId` read would have silently dropped the caller's OWN
 * documents — turning a leak fix into an availability bug on the same endpoint.
 * #970 added the alias list to `resourceCompanyId` for exactly this reason.
 *
 * A row carrying no resolvable tenancy under ANY alias is dropped, not kept:
 * tenancy that cannot be established is denied rather than assumed (#970).
 */
function ownCompanyOnly(rows, companyId) {
  if (!companyId) return [];
  return rows.filter(row => {
    const rowCompanyId = resourceCompanyId(row);
    return rowCompanyId !== null && String(rowCompanyId) === String(companyId);
  });
}

// ---------------------------------------------------------------------------
// GET /api/v1/me/equity
// ---------------------------------------------------------------------------
exports.getMyEquity = async (req, res) => {
  try {
    const { companyId, email } = req.user;

    let grants = [];

    // Issue #1173: `if (companyId) query.companyId` left the primary lookup
    // unscoped for a caller with no company scope — the #1033 shape, where the
    // filter silently skips itself and matches every tenant. A caller we cannot
    // place in a company has no "own" records to return.
    if (!companyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    // Issue #1380: there used to be a "primary" lookup here —
    //
    //     find('EquityGrant', { userId, companyId })
    //
    // guarded by `if (grants.length === 0)` around the email join below, with a
    // comment calling that join "the COMMON path, not a fallback (#687)".
    //
    // `EquityGrant` declares 33 fields and `userId` is not one of them, so that
    // query could never match anything. It has been DELETED rather than
    // renamed, because there is no userId-keyed lookup to repair: the model's
    // identity field is `employeeId`, and `employeeId` holds a STAKEHOLDER id,
    // not a user id — see controllers/equityGrantController.js:38-39 and :70,
    // which resolve `savedGrant.employeeId` via
    // `find('Stakeholder', { stakeholderId: ... })`.
    //
    // So email → stakeholderId → employeeId is not the common path, it is the
    // ONLY path. #687 evidently observed that the first query never returned
    // anything and documented the symptom instead of removing the cause, which
    // left a guaranteed-empty query running on every request and a comment that
    // made it look deliberate.
    //
    // Dropping it also removes the `if (grants.length === 0)` gate, which was
    // itself a latent bug: had the userId query ever started matching, it would
    // have SUPPRESSED the stakeholder lookup and returned a partial set.
    const stakeholderIds = await resolveOwnStakeholderIds(email, companyId);
    for (const stkId of stakeholderIds) {
      const stkGrants = await databaseAdapter.find('EquityGrant', { employeeId: stkId, companyId });
      grants.push(...ownCompanyOnly(stkGrants, companyId));
    }

    // Deduplicate by grantId
    const seen = new Set();
    grants = grants.filter(g => {
      const id = g.grantId || g._id || g.row_id;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });

    // Attach vesting schedule computation to each grant
    const enrichedGrants = grants.map(grant => {
      try {
        const vestingInfo = equityGrantService.calculateVestedShares(grant, new Date());
        return { ...grant, ...vestingInfo };
      } catch {
        return grant;
      }
    });

    return res.status(200).json(enrichedGrants);
  } catch (error) {
    console.error('[employeeSelfServiceController.getMyEquity]', error.message);
    return res.status(500).json({ error: error.message });
  }
};

// ---------------------------------------------------------------------------
// GET /api/v1/me/documents
// ---------------------------------------------------------------------------
exports.getMyDocuments = async (req, res) => {
  try {
    // `email` is no longer destructured — see the #1380 note below on why the
    // stakeholder-join lookup was removed rather than repointed.
    const { userId, companyId } = req.user;

    // Issue #1173: this handler was the worst of the three — it did not even
    // DESTRUCTURE companyId, so its PRIMARY lookup was unscoped too, not just
    // the email join. `find('Document', { userId })` therefore returned every
    // company's documents carrying a matching (substring-matching, per #979)
    // userId, with no second lookup required to trigger it. The issue reported
    // only the fallback path; the primary one was equally open.
    if (!companyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    // Documents are the one model here whose tenancy is NOT reliably on
    // `companyId` — documentController writes `ownerCompany` on some paths and
    // `companyId` on others. So the company term cannot go in the ZeroDB filter
    // without dropping half the caller's own rows; it is applied as a post-
    // filter by ownCompanyOnly, which reads every #970 alias. The filter still
    // narrows on the identity term, and ownCompanyOnly is what enforces tenancy.
    //
    // Issue #1380: the identity term was `{ userId }`, which `models/Document.js`
    // does not declare (26 fields; no `userId`, no `stakeholderId`), so this
    // matched nothing and /api/v1/me/documents returned `[]` for every
    // employee. The declared owner field is `uploadedBy`, and
    // documentController already treats it as exactly this ownership
    // relation — `doc.uploadedBy === req.user?.userId` is its own
    // "it's your document" test at controllers/documentController.js:397 and
    // :1103 — so this is the same question asked in the same terms.
    //
    // `uploadedBy` is re-asserted in JS as well, because ZeroDB
    // substring-matches string fields (#979) and `find()` applies no
    // exact-match post-filter (#875) — so a userId that is a prefix of
    // another's would otherwise return that other user's documents. This is
    // the same re-assertion resolveOwnStakeholderIds makes for `email`.
    let documents = ownCompanyOnly(
      await databaseAdapter.find('Document', { uploadedBy: userId }),
      companyId
    ).filter((doc) => String(doc.uploadedBy) === String(userId));

    // Issue #1380: the second lookup was
    // `find('Document', { stakeholderId: stkId })`, also undeclared — and
    // unlike the equity case there is no correct field to rename it to.
    // `Document` has NO stakeholder relation at all: its only identity field is
    // `uploadedBy` (a userId), and `relationships` links documents to other
    // DOCUMENTS (models/Document.js:189-211), not to stakeholders.
    //
    // So "documents belonging to my stakeholder record" is not a query this
    // schema can express, and the stakeholder resolution has been removed
    // rather than pointed at another field — a filter on a real-but-unrelated
    // key would hide the gap exactly as effectively as the undeclared one did,
    // which is the trap this issue warned about for the ROFR case.
    //
    // Delivering documents to an investor/employee by stakeholder identity is
    // genuinely unimplemented, and is tracked as a feature (#1393) rather than
    // papered over here. `email` is consequently no longer needed in this
    // handler.

    // Deduplicate
    const seen = new Set();
    documents = documents.filter(d => {
      const id = d._id || d.row_id || d.id;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });

    return res.status(200).json(documents);
  } catch (error) {
    console.error('[employeeSelfServiceController.getMyDocuments]', error.message);
    return res.status(500).json({ error: error.message });
  }
};

// ---------------------------------------------------------------------------
// GET /api/v1/me/valuation
// ---------------------------------------------------------------------------
exports.getMyValuation = async (req, res) => {
  try {
    // `userId` is no longer destructured: #1380 removed the dead
    // `{ userId, companyId }` EquityGrant lookup below, and grants are now
    // found only via the caller's own stakeholder records.
    const { companyId } = req.user;

    // Issue #1173/#1033: an undefined companyId SERIALISES AWAY in this filter
    // object, so `findOne({ companyId: undefined })` is `findOne({})` — it
    // returned an arbitrary company's 409A price per share to a scopeless
    // caller, and then priced that caller's shares with it. No greppable
    // signature, which is what #1033 is about; the guard has to be explicit.
    if (!companyId) {
      return res.status(403).json({ error: 'Access denied: no company scope' });
    }

    // Fetch the latest 409A valuation for the company
    const latestValuation = await Valuation409A.findOne(
      { companyId },
      { sort: { effectiveDate: -1 } }
    );

    if (!latestValuation) {
      return res.status(404).json({ error: 'No valuation found for this company' });
    }

    const pricePerShare = latestValuation.pricePerShare ||
      (latestValuation.fairMarketValue && latestValuation.totalShares
        ? latestValuation.fairMarketValue / latestValuation.totalShares
        : 0);

    // Calculate the employee's vested share value
    // Find grants using same multi-strategy lookup as getMyEquity
    // Issue #1173: the email join here was unscoped like the other two, and the
    // consequence is distinct from a plain read leak — a foreign grant did not
    // merely appear in a list, it was SUMMED into totalVestedShares and
    // multiplied by this company's price per share. So the employee's own
    // reported share value was silently wrong, with no foreign row visible in
    // the response to explain it. A corrupted number is harder to notice than
    // an extra list item, and this one is what an employee makes decisions on.
    //
    // Issue #1380: the dead `find('EquityGrant', { userId, companyId })`
    // primary lookup is removed here too, for the reasons given in
    // getMyEquity — `userId` is not one of EquityGrant's 33 declared fields,
    // and `employeeId` holds a stakeholderId, so there is no userId-keyed
    // lookup to repair. Dropping it also drops the `if (grants.length === 0)`
    // gate, which mattered more in THIS handler than in getMyEquity: had the
    // userId query ever matched, the gate would have suppressed the stakeholder
    // join and `totalVestedShares` would have been computed from a partial set
    // — understating the employee's own share value rather than merely
    // shortening a list.
    let grants = [];
    const stakeholderIds = await resolveOwnStakeholderIds(req.user.email, companyId);
    for (const stkId of stakeholderIds) {
      const stkGrants = await databaseAdapter.find('EquityGrant', { employeeId: stkId, companyId });
      grants.push(...ownCompanyOnly(stkGrants, companyId));
    }
    let totalVestedShares = 0;
    for (const grant of grants) {
      try {
        const { vestedShares } = equityGrantService.calculateVestedShares(grant, new Date());
        totalVestedShares += vestedShares || 0;
      } catch {
        // ignore individual grant computation failures
      }
    }

    const employeeShareValue = totalVestedShares * pricePerShare;

    return res.status(200).json({
      pricePerShare,
      valuationDate: latestValuation.effectiveDate,
      totalShares: latestValuation.totalShares || null,
      employeeShareValue
    });
  } catch (error) {
    console.error('[employeeSelfServiceController.getMyValuation]', error.message);
    return res.status(500).json({ error: error.message });
  }
};

// ---------------------------------------------------------------------------
// GET /api/v1/me/profile
// ---------------------------------------------------------------------------
exports.getMyProfile = async (req, res) => {
  try {
    const { userId } = req.user;

    const user = await databaseAdapter.findOne('User', { userId });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Strip sensitive fields
    const safeUser = { ...user };
    delete safeUser.password;
    delete safeUser.passwordResetToken;
    delete safeUser.passwordResetExpires;
    delete safeUser.inviteToken;
    delete safeUser.inviteTokenExpires;

    return res.status(200).json(safeUser);
  } catch (error) {
    console.error('[employeeSelfServiceController.getMyProfile]', error.message);
    return res.status(500).json({ error: error.message });
  }
};
