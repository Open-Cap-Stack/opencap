'use strict';

/**
 * Middleware that enforces company-scoped resource access.
 * Adds req.companyId from the authenticated user and provides
 * helpers for controllers to validate resource ownership.
 */

/**
 * Middleware: ensures req.user.companyId is present.
 * Attaches req.companyId for convenience.
 */
const requireCompanyScope = (req, res, next) => {
  if (!req.user?.companyId) {
    return res.status(403).json({ message: 'No company scope — access denied' });
  }
  req.companyId = req.user.companyId;
  return next();
};

/**
 * Issue #1007/#1008: roles that may act ACROSS companies.
 *
 * This used to be {admin, superadmin, super_admin}. It is now super_admin
 * only, because the product's own permission model says so:
 * middleware/rbacMiddleware.js gives `super_admin` three permissions that
 * `admin` does not have —
 *
 *     'platform:manage_roles', 'platform:manage_tenants', 'platform:view_audit_logs'
 *
 * and the two roles' permission lists are otherwise identical. Both hold
 * `admin:all`, which therefore means *all permissions*, not *all tenants*.
 * `platform:manage_tenants` being super_admin-exclusive is the declaration
 * that `admin` is a per-company role.
 *
 * Corroborated by call sites that already read it that way:
 * controllers/auditLogController.js:21 gates on `role === 'super_admin'`
 * (correct — `platform:view_audit_logs` is super_admin-only), and
 * apiKeyController.listApiKeys confines an admin's company-wide view to
 * req.user.companyId.
 *
 * NAMED `PLATFORM_ROLES` rather than kept as ADMIN_ROLES deliberately. The old
 * name invited the reading "roles that are admins", which is true of `admin`
 * and is exactly the wrong question. The question is "roles that transcend
 * company boundaries". A rename forces every call site to be looked at rather
 * than silently inheriting a changed meaning under a familiar name.
 *
 * ADMIN_ROLES remains exported as an alias so the 23 files that defined their
 * own local copy can import one definition instead of each carrying a set that
 * does not inherit corrections — the #984 drift, on the role set this time.
 */
const PLATFORM_ROLES = new Set(['superadmin', 'super_admin']);

/**
 * Back-compatible alias. Same object, so there is exactly one definition.
 * @deprecated prefer PLATFORM_ROLES — the name states the actual property.
 */
const ADMIN_ROLES = PLATFORM_ROLES;

/**
 * Issue #1007: the single role predicate. Normalises case, because roles come
 * from a DB user record rather than a validated enum — authMiddleware resolves
 * `role` from the stored user, so its casing is whatever was written.
 *
 * Use this rather than `PLATFORM_ROLES.has(role)` directly: a bare `.has()` is
 * case-sensitive and silently denies a correctly-privileged caller.
 */
const isPlatformRole = (role) => PLATFORM_ROLES.has(String(role || '').toLowerCase());

/**
 * Issue #970: alternate field names that carry a row's tenancy.
 *
 * The old rule — reject only when `resource.companyId` is truthy and differs —
 * granted access to ANY caller, at ANY company, for any row whose `companyId`
 * was unset. That was assumed to mean "belongs to no tenant". Querying
 * production showed the opposite: such rows are not tenant-less, they carry
 * their tenancy under a DIFFERENT field name.
 *
 * Of 710 rows sampled across the 16 tables these callers fetch, 48 had no
 * `companyId` — and almost all of them were attributable:
 *
 *     data_rooms  -> ownerCompany      (36 rows, 19 of them spacetime-industries,
 *                                       a real paying customer)
 *     spvs        -> ParentCompanyID   (8 rows, incl. ainative-studio-team)
 *
 * So "no companyId" was never a safe synonym for "public". Checking these
 * aliases converts 44 of those 48 rows from universally readable into correctly
 * scoped, without a backfill and without breaking their real owners' access.
 *
 * Ordered most-specific first. `ParentCompanyID` is the SPV spelling; the rest
 * are the spellings found in the tables above.
 */
const COMPANY_ID_ALIASES = [
  'companyId',
  'company_id',
  'ownerCompany',
  'ownerCompanyId',
  'ParentCompanyID',
  'parentCompanyId',
];

/**
 * Read a resource's effective tenancy, trying each known spelling.
 * Returns the first non-empty value, or null when the row genuinely carries no
 * tenancy under any known field.
 */
const resourceCompanyId = (resource) => {
  if (!resource || typeof resource !== 'object') return null;
  for (const key of COMPANY_ID_ALIASES) {
    const value = resource[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
};

/**
 * Issue #1161/#1162: strip tenancy fields from a client-supplied create or
 * update payload, for callers who may not reassign ownership.
 *
 * The ownership checks this module provides answer "may this caller touch this
 * record?" and never answer "may this caller change which company owns it?".
 * Those are different questions, and an ownership check immediately above the
 * write makes a handler read as complete — so the payload never gets a second
 * look. That is why the same gap recurred in #1021/#1102/#1140/#894/#1145/
 * #1161/#1162/#1168/#1170/#1174.
 *
 * Reassigning companyId MOVES the record into another tenant, which is worse
 * than a read leak and self-legitimising: after the move every subsequent
 * ownership comparison agrees the attacker owns it, so there is no later
 * refusal to notice.
 *
 * Lives here rather than per-controller (#1148's drift lesson, and #984's:
 * #1161/#1162's fix defined this twice, once in safeController and once in
 * tenderOfferController, so a correction to either would not have reached the
 * other). It strips the full COMPANY_ID_ALIASES list, not just `companyId`,
 * because resourceCompanyId READS any of those spellings — so writing any one
 * of them is enough to retenant a row.
 *
 * Platform roles keep the ability, because moving a record between tenants is a
 * legitimate operator action.
 *
 * Always returns a fresh object for an object payload, including for platform
 * roles. Callers treat the result as their own scratch copy and mutate it (e.g.
 * shareClassController normalises a type/classType alias on it); returning
 * req.body itself for platform roles would make those edits leak back into the
 * request for one role tier only — exactly the kind of role-dependent aliasing
 * that produces a bug nobody reproduces as a non-admin.
 *
 * @param {Object} payload - the client-supplied body
 * @param {Object} user - req.user
 * @returns {Object} a shallow copy, with tenancy fields removed unless the
 *   caller is a platform role. Non-object payloads are returned unchanged.
 */
const stripTenancyFields = (payload, user, options = {}) => {
  if (!payload || typeof payload !== 'object') return payload;

  const safe = { ...payload };
  if (isPlatformRole(user?.role)) return safe;

  for (const field of COMPANY_ID_ALIASES) delete safe[field];

  // Issue #1627 (part 2): this strip is DEPTH-1 by contract, and that contract
  // has now been the cause of two confirmed retenanting holes — #1596 (file
  // tenancy at `metadata.companyId`) and #1627 (agent-memory tenancy at
  // `metadata.company_id`). Both fixes were endpoint-local, so the primitive
  // was never told about either, and nothing in the repo would notice a third.
  //
  // The depth is deliberate and is NOT widened here. ~40 call sites pass
  // `req.body` straight in, and several legitimately carry nested client data
  // that happens to contain a `companyId` meaning something else (a report
  // filter naming a company to report ON, a webhook payload echoing a
  // provider's own field). Recursively deleting those would silently corrupt
  // real request data on paths that are correct today — a worse failure than
  // the one being guarded, and the #1007 shape (a fix that converts a
  // confidentiality bug into an availability bug).
  //
  // So instead of widening silently, it reports. A nested alias in a payload
  // handed to this function means one of two things, and both need a human:
  //
  //   1. the nested field IS tenancy (the #1596/#1627 shape) — the caller must
  //      strip the inner object too, as documentAuditController.js:550 and
  //      agentMemoryController.js:349 now do; or
  //   2. the nested field is unrelated data that merely shares a name — fine,
  //      and the caller should say so by passing { allowNested: true }.
  //
  // Loud-but-harmless is the point: no existing caller changes behaviour, and
  // the next instance surfaces as a warning in a test run instead of as a
  // security issue found months later by audit.
  // `allowNested` is how a caller records "checked; that nested companyId is
  // not this record's tenancy". A comment would drift; an argument the guard
  // test can read cannot.
  if (!options.allowNested) warnOnNestedTenancyAlias(safe, 'stripTenancyFields');

  return safe;
};

/**
 * Issue #1627 (part 2): find tenancy aliases BELOW the top level of a payload.
 *
 * Returns dotted paths, e.g. `['metadata.company_id']`, so a caller or a test
 * can report exactly which key to deal with rather than "something nested".
 *
 * Deliberate limits, because an over-eager scanner would be noise:
 * - the TOP level is skipped; `stripTenancyFields` already handles it, and
 *   reporting it would fire on every normal call.
 * - arrays are walked by index, because a batch payload (`items[0].companyId`)
 *   is exactly the shape `storeMemoriesBatch` handles and worth naming.
 * - depth is capped. Anything deeper than a few levels is not a tenancy field
 *   anyone addresses; an unbounded walk on a large body is a cost with no
 *   corresponding finding.
 * - a null/undefined/empty alias value is NOT reported. Those cannot retenant
 *   anything (`resourceCompanyId` skips them explicitly), so flagging them
 *   would mean warning about a payload that is already harmless.
 *
 * @param {*} value - the payload to scan
 * @param {Object} [options]
 * @param {number} [options.maxDepth=6] - how far below the top level to look
 * @returns {string[]} dotted paths of nested aliases carrying a real value
 */
const findNestedTenancyAliases = (value, { maxDepth = 6 } = {}) => {
  const found = [];
  const seen = new WeakSet();

  const walk = (node, prefix, depth) => {
    if (depth > maxDepth) return;
    if (!node || typeof node !== 'object') return;
    // Cycles: a request body can be constructed with one, and an unguarded
    // walk would hang the process rather than fail a test.
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, `${prefix}[${i}]`, depth + 1));
      return;
    }

    for (const [key, val] of Object.entries(node)) {
      const path = prefix ? `${prefix}.${key}` : key;

      // Only BELOW the top level — prefix is '' only at the root.
      if (prefix && COMPANY_ID_ALIASES.includes(key)
        && val !== undefined && val !== null && val !== '') {
        found.push(path);
        continue;
      }
      if (val && typeof val === 'object') walk(val, path, depth + 1);
    }
  };

  walk(value, '', 0);
  return found;
};

/**
 * Issue #1627 (part 2): the reporting half. Warns once per call, naming every
 * nested alias path found, so the message is actionable from a log line alone.
 *
 * A console.warn rather than a throw, on purpose. A throw here would turn any
 * payload that merely CONTAINS a nested `companyId` into a 500 — including the
 * legitimate cases in limit (2) above — so a guard meant to prevent a
 * confidentiality bug would cause an outage instead. The guard test added with
 * this change is what makes the warning enforceable; the warning is what makes
 * it discoverable at runtime too.
 *
 * @param {*} payload
 * @param {string} caller - name used in the message
 * @returns {string[]} the paths found, so callers and tests can assert on them
 */
const warnOnNestedTenancyAlias = (payload, caller = 'stripTenancyFields') => {
  const paths = findNestedTenancyAliases(payload);
  if (paths.length === 0) return paths;

  console.warn(
    `[companyScope #1627] ${caller}: payload carries ${paths.length} tenancy `
    + `alias(es) BELOW the top level — ${paths.join(', ')} — which this strip `
    + 'does NOT remove (it is depth-1 by contract). If those fields are the '
    + "record's real tenancy, strip the inner object too (see "
    + 'documentAuditController.js:550 and agentMemoryController.js:349, the two '
    + 'paths that do). This exact gap was #1596 and #1627. If they are '
    + 'unrelated data that merely shares the name, say so with '
    + 'stripTenancyFields(payload, user, { allowNested: true }).'
  );
  return paths;
};

/**
 * Issue #984: the deny/allow DECISION, with no opinion about the response.
 *
 * assertCompanyOwnership below is this predicate plus a 403. Controllers that
 * must answer 404 instead (anti-enumeration: a cross-company id must be
 * indistinguishable from a nonexistent one) previously had no way to reuse the
 * decision, so eight files copied the comparison inline — and when #970
 * corrected the rule here, none of those copies changed. Several even had the
 * corrected COMMENT pasted above the stale conditional, which is worse than no
 * comment at all.
 *
 * Exported so there is exactly one place that knows what "belongs to this
 * company" means.
 *
 * @param {Object|null} resource - The fetched resource
 * @param {Object} user - req.user
 * @returns {boolean} true when the caller may access the resource
 */
const isCompanyScopeSatisfied = (resource, user) => {
  if (!resource) return false;
  // Issue #1007: this was `ADMIN_ROLES.has(user?.role)` — case-SENSITIVE.
  // Roles arrive from a DB user record rather than a normalised enum, so a
  // stored 'Super_Admin' or 'SUPER_ADMIN' would have been denied platform
  // access. Every local copy of this check in the 23 rewired files normalised
  // with toLowerCase(); the shared helper did not, which is the inverse of the
  // #984 drift — the copies were stricter than the thing they copied.
  if (isPlatformRole(user?.role)) return true;

  const owner = resourceCompanyId(resource);
  // Issue #970: tenancy that cannot be determined under ANY known field is
  // denied, not allowed. This is the line the eight copies got wrong.
  if (!owner) return false;

  return owner === user?.companyId;
};

/**
 * Issue #1148: the ONE path-param company-ownership check.
 *
 * WHY THIS EXISTS. The global `verifyCompanyAccess` middleware cannot see path
 * params (#1050/#1051) — an `app.use(path, mw)` callback runs before Express
 * has matched the specific route, so `req.params` is empty there. A
 * `:companyId` route is therefore protected only by what its own controller
 * does, and the pattern adopted across #1011/#1016/#1017/#1019 was for each
 * controller to add its own local `assertCompanyParam`.
 *
 * That left NINE independently-maintained copies across 53 call sites:
 * financialAnalytics, riskAssessment, fundraisingAnalytics,
 * advancedAnalytics, termination, dilution, exercise, investorRights and
 * subscriptionTier. Exactly the drift shape #1007/#1008 spent PR #1076
 * eliminating for ADMIN_ROLES — a correction to the role set or the
 * case-normalisation would have had to be applied nine times by hand.
 *
 * A NEAR-MISS WORTH RECORDING, because the names actively mislead. Five copies
 * gated on `ADMIN_ROLES` and four on `PLATFORM_ROLES`, which reads like two
 * different authorization policies — and merging them would then have widened
 * access at five sites, letting a company-scoped `admin` cross tenants, which
 * is the #1007 bug itself. It does not, because `ADMIN_ROLES = PLATFORM_ROLES`
 * is literally the same object (aliased above with "Same object, so there is
 * exactly one definition"). So this merge is behaviour-preserving — but only
 * because #1007 had already collapsed the two sets.
 *
 * THE ENVELOPE IS PRESERVED PER CALLER, not flattened. Seven copies answered
 * `{error}` and two `{success: false, error}`. A client switching on
 * `body.success` would start reading `undefined` if that were "tidied", so the
 * shape is a parameter rather than a house style imposed here.
 *
 * Status and message text were byte-identical across all nine, and every copy
 * answered 403 — so unlike #1075's document templates there is no deliberate
 * 404-to-avoid-probing behaviour to accommodate.
 *
 * @param {Object} req - express request, for req.user
 * @param {Object} res - express response, written to on refusal
 * @param {string} companyId - the :companyId path param being acted on
 * @param {Object} [options]
 * @param {boolean} [options.success=false] - wrap the body as
 *   `{ success: false, error }` instead of a bare `{ error }`
 * @returns {boolean} true when allowed; false when the response has been sent
 */
const assertCompanyParam = (req, res, companyId, options = {}) => {
  // Platform roles cross companies. isPlatformRole normalises casing, which a
  // role read from a DB user record does not guarantee (#1007).
  if (isPlatformRole(req.user?.role)) return true;

  const deny = (message) => {
    res.status(403).json(
      options.success ? { success: false, error: message } : { error: message }
    );
    return false;
  };

  const callerCompanyId = req.user?.companyId;
  // A caller with no company scope is refused outright rather than treated as
  // a wildcard — the contract #950/#916 established and #996 found inverted.
  if (!callerCompanyId) return deny('Access denied: no company scope');

  if (companyId !== callerCompanyId) {
    return deny('Access denied: resource belongs to another company');
  }

  return true;
};

/**
 * Validates that a fetched resource belongs to the requesting user's company.
 * Returns false and sends 403/404 if it does not.
 *
 * Issue #970: a resource whose tenancy cannot be determined under ANY known
 * field is now DENIED to non-admins rather than allowed. The previous
 * allow-on-null behaviour was the "null matches everything" bug class already
 * fixed ad-hoc at the list level in #845/#846/#848/#849, baked into the shared
 * single-record gate those same fixes rely on.
 *
 * Denying is safe here because the alias lookup above resolves the tenancy of
 * 44 of the 48 real null-companyId rows found in production. The handful that
 * remain carry no tenancy field at all (3 spv_assets, 1 activity — all of them
 * test artifacts), so denying them to non-admins costs no real access while
 * closing the hole. Admins still reach everything, which is the escape hatch
 * for any legacy row that genuinely needs recovering.
 *
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 * @param {Object|null} resource - The fetched resource to validate
 * @returns {boolean} true if access is allowed, false if a 403/404 was sent
 */
const assertCompanyOwnership = (req, res, resource) => {
  if (!resource) {
    res.status(404).json({ error: 'Resource not found' });
    return false;
  }
  // Issue #1007: platform roles bypass the company scope check — and only
  // platform roles, which no longer includes plain `admin`. Uses the shared
  // predicate rather than a bare .has() so casing cannot silently deny.
  if (isPlatformRole(req.user?.role)) {
    return true;
  }

  const owner = resourceCompanyId(resource);

  // Issue #984: the decision itself now lives in isCompanyScopeSatisfied, so
  // this function is only the 403 wrapper around it. Keeping the two in one
  // place is the whole point — the duplicated-logic drift is what #984 fixes.
  if (isCompanyScopeSatisfied(resource, req.user)) {
    return true;
  }

  // Issue #970: deny by default when tenancy is indeterminable. Previously this
  // fell through to `return true`, so an unattributable row was readable and
  // writable by every authenticated caller regardless of their own company.
  if (!owner) {
    res.status(403).json({ error: 'Access denied: resource has no company scope' });
    return false;
  }

  res.status(403).json({ error: 'Access denied: resource belongs to another company' });
  return false;
};

/**
 * Issue #1178: DENY when the ownership field is unset, rather than allow.
 *
 * This is the exact "null matches everything" bug class that #970 already
 * fixed for assertCompanyOwnership and isCompanyScopeSatisfied in this same
 * file — and assertUserOwnership, their sibling fifteen lines away, was not
 * updated with it. The extensive #970 comments sit directly above this
 * function explaining why allow-on-null is wrong, which is its own small
 * lesson: a fix applied to two of three helpers in one file, with the
 * reasoning written down next to the third.
 *
 * Reproduced before changing it, against the one production call site
 * (equityGrantController.getEquityGrantById), which selects the field as
 * `grant.userId ? 'userId' : 'employeeId'`:
 *
 *   grant owned by employee-A                  -> ALLOWED   (correct)
 *   grant owned by employee-B                  -> denied    (correct)
 *   grant with NEITHER field (-> employeeId)   -> ALLOWED   (the bug)
 *   grant with empty-string userId             -> ALLOWED   (the bug)
 *
 * So an `employee` could read any grant in their own company that happened to
 * carry no assignee — and an unassigned-or-partially-migrated grant is exactly
 * the row most likely to exist. The company check above it still applies, so
 * this is an intra-company confidentiality failure rather than cross-tenant:
 * one employee reading a colleague's equity terms, which is precisely what the
 * employee self-service branch exists to prevent.
 *
 * Denying is safe for the only caller: the branch runs ONLY for role
 * 'employee', and an employee has no legitimate claim to a grant that names no
 * owner. Every other role skips this check entirely and is unaffected, so this
 * cannot remove access any non-employee had — the taxDocumentController/SPV.js
 * trap, where narrowing removed the path a role was relying on.
 *
 * 403 rather than 404 is kept from the original: the grant's existence is
 * already established by the company check that ran before this, so there is
 * nothing left to conceal by pretending it is missing.
 *
 * @param {Object} req - Express request
 * @param {Object} res - Express response
 * @param {Object|null} resource - The fetched resource
 * @param {string} userIdField - Field naming the owning user
 * @returns {boolean} true if access is allowed, false if a 403/404 was sent
 */
const assertUserOwnership = (req, res, resource, userIdField = 'userId') => {
  if (!resource) {
    res.status(404).json({ error: 'Resource not found' });
    return false;
  }

  const owner = resource[userIdField];

  // Ownership that cannot be established is DENIED, not assumed — #970's rule,
  // now applied consistently across all three helpers in this file.
  if (!owner) {
    res.status(403).json({ error: 'Access denied: resource has no owner to verify against' });
    return false;
  }

  if (owner !== req.user?.userId) {
    res.status(403).json({ error: 'Access denied: resource belongs to another user' });
    return false;
  }

  return true;
};

/**
 * Issue #999/#1001: a tenancy value is usable only if it is a non-empty string.
 *
 * The old `req.body?.companyId || …` chain already skipped '' and null by
 * virtue of being a truthiness chain, but it did NOT skip a non-string. A body
 * of `{ companyId: { $ne: null } }` returned that object verbatim, and the
 * caller then either persisted it as a row's tenancy or passed it into a
 * filter — where a Mongo-style operator object is an injection, and where the
 * ZeroDB adapter serialises it to something that matches nothing. Found while
 * writing the #999 symmetry test, not reported in either issue.
 *
 * Keeping this as a named predicate rather than inlining `typeof` twice means
 * the alias loop below and any future reader share one definition of "a
 * company id I am willing to act on".
 */
const isUsableCompanyId = (value) => typeof value === 'string' && value !== '';

/**
 * Issue #999/#1001: read a client-named target company from a request, trying
 * every alias spelling the READ side knows.
 *
 * Scan order is COMPANY_ID_ALIASES as the outer loop and body-before-query as
 * the inner one, so precedence is a property of the alias list rather than of
 * object key order. #1001 called this out explicitly: a payload can carry two
 * tenancy fields, and `for (const k of Object.keys(body))` would resolve
 * whichever the client happened to serialise first — attacker-chosen
 * precedence. Driving the loop off the fixed list makes it deterministic.
 *
 * NOT exported. This reads CLIENT-SUPPLIED values and is only ever safe inside
 * the platform-role branch of resolveTargetCompanyId. Exporting it would make
 * "read the caller's requested company" available as a one-liner with no role
 * gate attached, which is the shape of every override bug in #950/#988/#996.
 */
const requestedCompanyId = (req) => {
  for (const alias of COMPANY_ID_ALIASES) {
    const fromBody = req?.body?.[alias];
    if (isUsableCompanyId(fromBody)) return fromBody;

    const fromQuery = req?.query?.[alias];
    if (isUsableCompanyId(fromQuery)) return fromQuery;
  }
  return null;
};

/**
 * Resolves the target companyId for create/write operations.
 * Platform roles can name a different company in the request body or query
 * (multi-company management, MCP operations). Every other role always gets
 * their JWT companyId enforced.
 *
 * Issue #999/#1001: this used to read a LITERAL `companyId` only, while
 * resourceCompanyId — the read-side half of the same concept — had been taught
 * a six-spelling alias list by #970, because production rows genuinely carry
 * tenancy under different names (`data_rooms` -> `ownerCompany`, 36 rows, 19 of
 * them a real paying customer's; `spvs` -> `ParentCompanyID`). The two halves
 * therefore disagreed on 5 of the 6 spellings.
 *
 * The failure direction was CORRECTNESS, not a leak, which is exactly what made
 * it dangerous: the read side could RECOGNISE an SPV's `ParentCompanyID` while
 * the write side could not FIND it, so a legitimate platform admin naming a
 * target company under the endpoint's own field name was silently pinned to
 * their OWN company — or refused outright where the call site treats null as
 * "no scope". That happened for real: applying this helper to SPV.createSPV
 * during #988/#996 returned null for a legitimate admin and 403'd
 * admin-initiated SPV creation. The merged #997 worked around it by reading the
 * override from the endpoint's own field names inline, which left the trap
 * armed for the next caller who reaches for the helper by name.
 *
 * Two deliberate decisions, both of which #1001 flagged as needing deciding
 * rather than assuming:
 *
 *   1. THE ROLE GATE DOES NOT WIDEN. The alias scan sits strictly inside the
 *      `isPlatformRole` branch. Widening WHERE a target may be read from while
 *      leaving WHO may name one untouched is the whole fix; letting an alias
 *      become reachable by a non-platform caller would convert a correctness
 *      bug into a cross-tenant write. tests/security/resolverAliasSymmetry
 *      asserts every alias is ignored for every non-platform role, in both
 *      body and query, rather than only checking `companyId`.
 *
 *   2. PRECEDENCE IS EXPLICIT. See requestedCompanyId above — alias-list order
 *      is the outer loop, so a payload carrying two tenancy fields resolves
 *      deterministically and not by client-chosen key order.
 *
 * The non-platform branch is unchanged, and the platform fallback to the
 * caller's own JWT company is unchanged: a platform caller who names nothing
 * still acts on their own company, and a caller with no company still gets
 * null so that call sites' `if (!companyId) return 403` guards keep firing.
 *
 * @param {Object} req - Express request
 * @returns {string|null} The resolved companyId
 */
const resolveTargetCompanyId = (req) => {
  // Issue #1007: `isAdmin` here now means "platform role", so a plain `admin`
  // can no longer name another company in the body or query. The variable name
  // is kept to avoid churn across call sites, but the semantics changed.
  const isAdmin = isPlatformRole(req.user?.role);

  // Platform roles only: a target company may be named in body or query, under
  // any spelling the read side would recognise (#999/#1001).
  if (isAdmin) {
    const requested = requestedCompanyId(req);
    if (requested) return requested;
    return isUsableCompanyId(req.user?.companyId) ? req.user.companyId : null;
  }

  // Every other role: always the JWT companyId (prevents spoofing). No alias is
  // consulted here — a non-platform caller's request body must never be able to
  // name, or acquire, a company scope.
  return isUsableCompanyId(req.user?.companyId) ? req.user.companyId : null;
};

const enforceCompanyScope = (req, res, next) => {
  if (!req.user) {
    return next();
  }

  const resolved = resolveTargetCompanyId(req);

  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
    if (req.body && typeof req.body === 'object') {
      req.body.companyId = resolved;
    }
  }

  if (req.method === 'GET' || req.method === 'DELETE') {
    if (req.query && req.query.companyId) {
      req.query.companyId = resolved;
    }
  }

  req.resolvedCompanyId = resolved;
  return next();
};

/**
 * Issue #1060: the SERVICE-layer counterpart to assertCompanyOwnership.
 *
 * WHY A SERVICE-LAYER VARIANT EXISTS AT ALL
 *
 * #973's fix added a guard inside a service with this reasoning, which it
 * stated and which is right:
 *
 *   "The check lives HERE rather than only in the controller because the
 *    service is the enforcement point — any other caller would bypass a
 *    controller-only guard."
 *
 * assertCompanyOwnership cannot be reused there: it takes (req, res) and
 * writes an HTTP response. A service has neither.
 *
 * THE SENTINEL, AND WHY OMISSION MUST DIFFER FROM PLATFORM ACCESS
 *
 * The naive version of "require a scope" is "throw when it is falsy". That
 * breaks legitimate callers: riskAssessmentController deliberately passes
 * `null` for a platform caller —
 *
 *     isPlatformCaller(req) ? null : req.user?.companyId
 *
 * — so refusing falsy would lock super_admin out. Failing closed is not
 * automatically safe; that assumption is exactly what broke SPV lifecycle
 * transitions in #1007.
 *
 * So platform access gets an explicit sentinel value, and an omitted argument
 * is refused. Deliberate platform access stays expressible; omission — the bug
 * being fixed — does not.
 *
 * WHY A STRING AND NOT A Symbol
 *
 * A Symbol was the first choice, reasoning that no companyId, JSON payload or
 * env var could produce one by accident. That is wrong here, and HOW it failed
 * is worth recording:
 *
 *   a Symbol's identity is per-module-instance, so it is NOT stable across
 *   jest.resetModules(), or across any duplicated module graph.
 *
 * riskAlertScoping.test.js calls resetModules() and re-requires the
 * controller, which then held a DIFFERENT Symbol — same description — from the
 * one the test held. The comparison failed while printing two
 * identical-looking values, which is a genuinely confusing failure. The same
 * shape appears in production anywhere a module is loaded twice. A sentinel
 * whose entire job is to be recognised must not depend on module identity.
 *
 * So: a long, namespaced, unguessable string. The accidental-collision worry
 * the Symbol was meant to address is handled by the value itself (no tenant id
 * resembles it) and by the fact that any client-supplied companyId reaching
 * this function has already passed resolveTargetCompanyId /
 * verifyCompanyAccess, which compare against the caller's OWN company and
 * never mint arbitrary scopes.
 *
 * Deciding WHO deserves the sentinel stays a controller concern, using
 * PLATFORM_ROLES — the service only honours the decision.
 *
 * @param {Object|null} resource - the record read back from the database
 * @param {string|undefined} scope - a companyId, or PLATFORM_SCOPE
 * @param {Object} [opts]
 * @param {string} [opts.what] - noun for the error message
 * @returns {boolean} true when access is permitted
 * @throws {Error} when `scope` was omitted — a programming error, not a
 *   permission one, so it is loud rather than silently denying
 */
const PLATFORM_SCOPE = '__companyScope.PLATFORM_SCOPE.f3a9c1__';

const isServiceScopeSatisfied = (resource, scope, opts = {}) => {
  const what = opts.what || 'record';

  // An omitted scope is a CALLER BUG — a new caller that did not know this
  // function needs tenancy. Throwing names it at the first call rather than
  // letting it inherit the old silent pass. Deliberately distinct from a
  // permission denial, which returns false, because the two want different
  // handling upstream (500 vs 404).
  if (scope === undefined) {
    throw new Error(
      `[#1060] company scope is required to act on this ${what}. Pass the caller's ` +
      `companyId, or companyScope.PLATFORM_SCOPE for a verified platform caller ` +
      `(PLATFORM_ROLES). This argument used to default, which silently skipped the ` +
      `ownership check for every caller that omitted it.`
    );
  }

  if (scope === PLATFORM_SCOPE) return true;

  // Everything below reuses resourceCompanyId, so the alias list (#970) and
  // the deny-on-indeterminate decision (#970, measured against 710 production
  // rows) apply identically here rather than being reimplemented — the drift
  // #984 documented came from exactly that kind of local copy.
  if (!resource) return false;
  const owner = resourceCompanyId(resource);
  if (!owner) return false;  // tenancy indeterminable -> deny (#970)
  if (!scope) return false;  // a falsy-but-present scope establishes nothing
  return String(owner) === String(scope);
};

module.exports = {
  requireCompanyScope,
  assertCompanyOwnership,
  assertUserOwnership,
  resolveTargetCompanyId,
  enforceCompanyScope,
  // Issue #1060: the service-layer enforcement point. See the note above for
  // why the platform case is a Symbol and an omitted argument throws.
  PLATFORM_SCOPE,
  isServiceScopeSatisfied,
  // Issue #984: exported so controllers that must keep their own response shape
  // (404 for anti-enumeration, success:false envelopes, res.send vs res.json)
  // can still share the tenancy-resolution LOGIC instead of reimplementing it.
  // The drift #984 documents happened because the logic was only reachable
  // through assertCompanyOwnership, so any caller needing a different status
  // code had to copy the comparison — and then missed the #970 fix.
  resourceCompanyId,
  isCompanyScopeSatisfied,
  assertCompanyParam,
  // Issue #1161/#1162/#1168/#1170/#1174: the write-side counterpart to the
  // ownership checks above. Exported from here so there is one definition,
  // covering every alias resourceCompanyId reads.
  stripTenancyFields,
  COMPANY_ID_ALIASES,
  // Issue #1627 (part 2): the depth-1 contract's guard rails. stripTenancyFields
  // deliberately does NOT recurse — ~40 callers pass req.body straight in and
  // some carry nested client data whose `companyId` means something else — so
  // instead of widening it silently, a nested alias is REPORTED.
  //
  // findNestedTenancyAliases is exported for the guard test that enumerates
  // write paths, and for any handler that wants to decide for itself. It
  // returns dotted paths, so a finding names the exact key.
  findNestedTenancyAliases,
  warnOnNestedTenancyAlias,
  // Issue #1007/#1008: PLATFORM_ROLES is the name that states the property
  // being tested — "may act across companies" — and is super_admin only.
  // ADMIN_ROLES is the same object, kept so the files that defined their own
  // local copy can import one definition rather than each carrying a set that
  // silently does not inherit corrections.
  PLATFORM_ROLES,
  ADMIN_ROLES,
  // Prefer this over a bare PLATFORM_ROLES.has(role) — it normalises casing,
  // which roles read from a DB user record do not guarantee.
  isPlatformRole,
};
