// controllers/Company.js
// Migrated from MongoDB/Mongoose to ZeroDB
// Issue #16: Migrate Company controller to ZeroDB

const zerodbService = require('../services/zerodbService');
// Issue #1326: the shared row unwrap lives in its OWN module, not on
// zerodbService, because 108 test files mock that module with hand-written
// factories — so a pure helper reached through it is absent in any of them.
const rowUnwrap = require('../services/zerodbRowUnwrap');
const emailService = require('../services/emailService');
const User = require('../models/User');
const {
  isCompanyScopeSatisfied,
  isPlatformRole,
  resolveTargetCompanyId
} = require('../middleware/companyScope');

const TABLE_NAME = 'companies';
const VALID_COMPANY_TYPES = ['startup', 'corporation', 'non-profit', 'government'];
const VALID_ENTITY_TYPES = ['C_CORP', 'S_CORP', 'LLC', 'LP', 'DELAWARE_C_CORP', 'DELAWARE_LLC'];
const LEGAL_STRUCTURE_FIELDS = [
  'entityType', 'stateOfIncorporation', 'dateOfIncorporation',
  'qualifiedSmallBusiness', 'section1202Eligible', 'taxStatus',
  'registeredAgentName', 'registeredAgentAddress', 'ein',
  'fiscalYearEnd', 'authorizedShares'
];

/**
 * Unwrap ZeroDB response to a flat array of row objects.
 * queryTable may return { data: [...] } or a plain array.
 * Each item may have row_data wrapping the actual fields.
 */
/**
 * Issue #1326: delegates to the shared rowUnwrap helper, which carries #1082's
 * non-enumerable queryFailed marker across the map. The hand-rolled version
 * here returned a NEW array from `.map(...)`, silently discarding it — so a
 * missing table read as "no rows", which is the exact failure mode #1082 was
 * filed to end. `idFields` preserves this caller's response shape byte for
 * byte; see services/zerodbRowUnwrap.js for why it is its own module.
 */
function unwrapZeroDBResponse(result) {
  return rowUnwrap.unwrapRows(result, undefined, { idFields: ['id', '_id'] });
}

/**
 * Fields from the claimable-account flow that must never reach a client.
 * Kept local so this controller does not depend on model load order.
 */
const CLAIM_SENSITIVE_FIELDS = [
  'claimTokenHash',
  'claimTokenExpires',
  'claimContactEmail'
];

/**
 * Strip claim-flow secrets from a company row before serving it.
 *
 * Applied on every read path, including for the caller's own company — a
 * claimed company keeps its claim residue in the row for audit, but that
 * residue never leaves the server.
 */
function stripClaimFields(company) {
  if (!company || typeof company !== 'object') return company;
  const safe = { ...company };
  for (const field of CLAIM_SENSITIVE_FIELDS) {
    delete safe[field];
  }
  return safe;
}

/**
 * Drop companies that have not yet been claimed by a human.
 *
 * A pending_claim company was created by an AI agent on someone's behalf and
 * has no owner yet. It must not appear in any listing or directory: only the
 * holder of its claim token, via /api/v1/companies/claim, may see it at all.
 */
function excludePendingClaim(companies) {
  return (companies || []).filter(c => !c || c.status !== 'pending_claim');
}

/**
 * Issue #1091: the ownership gate for the ROOT TENANT ENTITY.
 *
 * Every by-id and by-identifier handler in this file resolved a company row and
 * acted on it with no comparison against the caller at all. The routes gate on
 * `hasPermission`, which reads as restrictive but is not: `read:companies` is
 * granted to all NINE role blocks in middleware/rbacMiddleware.js, `investor`,
 * `employee` and `client` included, so the read path was open to the platform's
 * lowest-privilege accounts. `write:companies` reaches founder and manager;
 * `delete:companies` reaches the admin tiers, which post-#1007 are company-
 * scoped and therefore must not be able to touch another tenant.
 *
 * Why this file is not just another by-ID IDOR. A company row IS the tenant.
 * The record holds TaxID/EIN, registered agent, state and date of
 * incorporation, entity type and authorized shares — and deleteCompanyById
 * cascade-deletes stakeholders, equity_grants, securities, valuations,
 * documents, activities, notifications and transactions. A successful write
 * here does not corrupt one domain object, it can erase a company's entire
 * presence on the platform.
 *
 * The tenancy comparison has a twist specific to this table. For every other
 * resource, `row.companyId` points AT the owning tenant; here it IS the
 * tenant's own identity, and the same row is addressable three ways — by
 * business `companyId`, by ZeroDB `row_id`, and by the `_id` that
 * unwrapZeroDBResponse derives from row_id. So a caller may legitimately
 * address their own company by an id that is not equal to their
 * `req.user.companyId`, and a comparison against the PATH PARAMETER would
 * wrongly refuse them. The decision is therefore always made against the
 * RESOLVED ROW, never against the id in the URL.
 *
 * isCompanyScopeSatisfied is used rather than a local comparison so that the
 * #970 rule (tenancy that cannot be determined under any known field is DENIED,
 * not allowed) and the post-#1007 super_admin-only platform scope are inherited
 * here instead of being reimplemented and then drifting — the #984 failure.
 * Note `_id` is deliberately not one of its aliases, so a row's surrogate key
 * can never be mistaken for a tenancy value.
 *
 * Returns true when the request has been answered and the caller must stop.
 *
 * 404 rather than 403, deliberately. These endpoints are directly enumerable:
 * `GET /by-company-id/:companyId` takes a guessable business identifier, and a
 * 403-vs-404 split would turn either endpoint into a confirmed-existence oracle
 * over the platform's full tenant list. A cross-tenant id is therefore made
 * indistinguishable from one that does not exist. This is the same
 * anti-enumeration reasoning #984 documents for the controllers that keep their
 * own 404 shape, which is why the shared helper exposes the decision separately
 * from assertCompanyOwnership's 403 wrapper.
 */
const denyForeignCompany = (req, res, companyRow) => {
  if (isCompanyScopeSatisfied(companyRow, req.user)) {
    return false;
  }
  return !!res.status(404).json({ message: 'Company not found' });
};

/**
 * Create a new company
 * @route POST /api/companies
 */
exports.createCompany = async (req, res) => {
  try {
    const body = req.body;

    // Accept both frontend field names (name, companyType) and backend names (CompanyName, CompanyType).
    const CompanyName = body.CompanyName || body.name;
    // Map frontend companyType values to backend enum values
    const COMPANY_TYPE_MAP = {
      'Delaware C-Corp': 'startup',
      'LLC': 'startup',
      'Other': 'startup',
      'startup': 'startup',
      'corporation': 'corporation',
      'non-profit': 'non-profit',
      'government': 'government',
    };
    const CompanyType = COMPANY_TYPE_MAP[body.CompanyType] || COMPANY_TYPE_MAP[body.companyType] || body.CompanyType || body.companyType;
    const RegisteredAddress = body.RegisteredAddress;
    const TaxID = body.TaxID;
    const corporationDate = body.corporationDate;
    const companyId = body.companyId;

    // CompanyName and CompanyType are always required
    if (!CompanyName || !CompanyType) {
      return res.status(400).json({ message: 'Invalid company data' });
    }

    // If companyId is explicitly provided, all other required fields must also be present
    if (companyId && (!RegisteredAddress || !TaxID || !corporationDate)) {
      return res.status(400).json({ message: 'Invalid company data' });
    }

    // If companyId is NOT provided, validate that none of the other required fields are provided
    // (partial onboarding mode — auto-generate missing fields)
    if (!companyId && (RegisteredAddress || TaxID || corporationDate)) {
      return res.status(400).json({ message: 'Invalid company data' });
    }

    // Validate CompanyType enum
    if (!VALID_COMPANY_TYPES.includes(CompanyType)) {
      return res.status(400).json({
        message: `CompanyType must be one of: ${VALID_COMPANY_TYPES.join(', ')}`
      });
    }

    // Validate entityType if provided
    if (req.body.entityType && !VALID_ENTITY_TYPES.includes(req.body.entityType)) {
      return res.status(400).json({
        message: `entityType must be one of: ${VALID_ENTITY_TYPES.join(', ')}`
      });
    }

    const now = new Date().toISOString();
    const resolvedCompanyId = companyId || `COMP-${Date.now()}`;
    const resolvedAddress = RegisteredAddress || 'TBD';
    const resolvedTaxID = TaxID || 'TBD';
    const resolvedCorpDate = corporationDate || now;

    const companyData = {
      companyId: resolvedCompanyId,
      CompanyName,
      CompanyType,
      RegisteredAddress: resolvedAddress,
      TaxID: resolvedTaxID,
      corporationDate: resolvedCorpDate,
      createdAt: now,
      updatedAt: now
    };

    // Include optional legal structure fields if provided
    for (const field of LEGAL_STRUCTURE_FIELDS) {
      if (req.body[field] !== undefined) {
        companyData[field] = req.body[field];
      }
    }

    // Check for duplicate companyId
    const existing = await zerodbService.queryTable(TABLE_NAME, { filter: { companyId: resolvedCompanyId } });
    const existingRows = unwrapZeroDBResponse(existing);
    if (existingRows.length > 0) {
      return res.status(409).json({ message: 'Company with this companyId already exists' });
    }

    // Insert into ZeroDB
    const result = await zerodbService.insertRow(TABLE_NAME, companyData);

    // Return the created company (insertRow returns { data: [...] })
    const savedCompany = result.data?.[0] || result.rows?.[0] || result;
    const company = savedCompany?.row_data
      ? { ...savedCompany.row_data, _id: savedCompany.row_id || savedCompany.row_data._id, row_id: savedCompany.row_id }
      : savedCompany;

    // If the user has no companyId yet (onboarding), link them to the new company and promote to founder
    //
    // Issue #1321: this linkage already existed — that issue's table says
    // "POST /api/v1/companies creates the company row but does not link the
    // creating user to it", which is the one row of its analysis that is
    // wrong. The end-to-end property it asks to be asserted (a freshly
    // registered user can reach a non-null companyId through public API calls
    // alone) already held. Two narrower defects in HOW it links did not.
    let companyLinked = false;
    const linkableUserId = req.user?.userId || req.user?.id || req.user?._id;

    // #1321: refuse to link when there is no id to filter the user row by.
    // This was `filter: { _id: req.user.userId }` unconditionally, so a token
    // without a userId produced `{ _id: undefined }` — which serialises away
    // (#1033) and is a MULTI-ROW update with no WHERE clause, setting this
    // company and the founder role on every user row the filter reaches. A
    // mass privilege write is a far worse outcome than a user who has to
    // re-run onboarding.
    if (req.user && !req.user.companyId && linkableUserId) {
      // #1321: link the company that was actually CREATED, never one the
      // caller named. `resolvedCompanyId` is `body.companyId || COMP-<ts>`, so
      // a caller supplying `companyId` in the body previously chose their own
      // tenant id — the exact thing #1197 removed from PUT /auth/profile, and
      // it would let someone self-assign into a guessed or known existing
      // tenant id if the duplicate check above were ever relaxed. The id is
      // taken from the persisted row, and only when it is a company this
      // request genuinely created.
      const newCompanyId = company?.companyId;
      const callerNamedTheId = !!companyId;

      if (newCompanyId && !callerNamedTheId) {
        const ADMIN_ROLES = ['founder', 'admin', 'super_admin'];
        const userUpdate = { companyId: newCompanyId, updatedAt: new Date().toISOString() };
        if (!ADMIN_ROLES.includes(req.user.role)) {
          userUpdate.role = 'founder';
        }
        try {
          // Issue #2148: address the row by the key it actually carries.
          //
          // This was `updateRows('users', { filter: { _id: linkableUserId } })`.
          // `linkableUserId` is `req.user.userId` whenever one exists — the
          // BUSINESS id (`<emailprefix>_<ts>`, `user_<uuid>`, ...) that the
          // JWT carries and authMiddleware loads the user by — while the row's
          // `_id` is an independent uuidv4 written by ZeroDBModel.create. The
          // two never coincide for a user this app created, so the filter
          // matched nothing, updateRows resolved `{ modified_count: 0 }`, and
          // the handler reported a link that never happened. Every other
          // user-by-JWT-id lookup already keys on `userId` first (authController
          // refresh/me paths, authMiddleware.findUserCached); this now does too,
          // through the same model, falling back to `_id` only for a legacy row
          // that has no `userId` at all.
          const userKey = req.user.userId
            ? { userId: req.user.userId }
            : { _id: linkableUserId };
          const result = await User.updateOne(userKey, userUpdate);
          const modified = result?.modifiedCount ?? result?.modified_count;
          // Only an observed single-row write counts as a link. 0 means the
          // user row was not found under that key; >1 would mean the key is
          // not unique — neither is a state the client should be told is done.
          companyLinked = modified === 1;
          if (!companyLinked) {
            console.error(
              `[#2148] Company ${newCompanyId} was created but linking its creator ` +
              `(${JSON.stringify(userKey)}) modified ${modified} user rows, not 1; ` +
              'reporting companyLinked:false.'
            );
          }
        } catch (userUpdateError) {
          // The company row exists, so failing the request would tell the
          // caller their company was not created when it was — and a retry
          // would hit the duplicate check. Reported via `companyLinked: false`
          // instead.
          console.error('Failed to update user after company creation:', userUpdateError.message);
        }
        if (companyLinked) {
          emailService.sendOnboardingComplete({
            to: req.user.email,
            firstName: req.user.name?.split(' ')[0],
            companyName: CompanyName
          }).catch(err => console.error('Failed to send onboarding complete email:', err.message));
        }
      }
    }

    // #1321: tell the client whether its token is now stale. The caller's JWT
    // still carries `companyId: null`, so without this signal a client would
    // create the company, believe it succeeded, and keep making scopeless
    // calls — the same silently-orphaned-data failure in a new costume. Only
    // ever true when the write actually succeeded.
    res.status(201).json({ ...company, companyLinked, tokenRefreshRequired: companyLinked });
  } catch (error) {
    console.error('Error creating company:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Get all companies
 * @route GET /api/companies
 */
exports.getAllCompanies = async (req, res) => {
  try {
    // Scope to the authenticated user's company — never return all companies.
    //
    // Issue #1091: this was `req.query?.companyId || req.user?.companyId`, the
    // client-supplied-override shape #950 swept elsewhere. The comment above
    // already claimed the endpoint was scoped, and the fallback made it read
    // that way, but the override came FIRST and had no role check — so any
    // role could name another tenant in the query string and be served that
    // tenant's company record. resolveTargetCompanyId honours an override only
    // for the platform tier and otherwise pins to the caller's own company.
    const userCompanyId = resolveTargetCompanyId(req);
    if (!userCompanyId) {
      return res.status(200).json([]);
    }

    const result = await zerodbService.queryTable(TABLE_NAME, { filter: { companyId: userCompanyId } });
    const rows = unwrapZeroDBResponse(result);

    // Issue #1091 / #979: post-filter for EXACT tenancy, because the filter
    // above is not exact. ZeroDB substring-matches JSON (row_data) fields, and
    // zerodbService's write paths (updateRows/deleteRows) already carry an
    // exact-match post-filter with a comment citing this defect — queryTable,
    // the read path, does not. On this table that is not hypothetical: a filter
    // for 'ainative-studio' also matches 'ainative-studio-team', and both are
    // real tenants on this platform, so even the correctly-scoped query could
    // hand a caller a NEIGHBOURING company's legal record.
    //
    // Compared against userCompanyId rather than req.user.companyId because
    // that is the TARGET this request resolved to — for a platform-tier caller
    // using the override legitimately, the rows belong to another tenant by
    // design, and comparing against the caller's own company would discard
    // exactly the rows they asked for.
    const exact = rows.filter(row => String(row?.companyId) === String(userCompanyId));

    // Defence in depth: drop unclaimed companies and strip claim secrets, even
    // though the query above is already scoped to the caller's own companyId.
    const companies = excludePendingClaim(exact).map(stripClaimFields);

    if (!companies || companies.length === 0) {
      return res.status(200).json([]);
    }

    res.status(200).json(companies);
  } catch (error) {
    console.error('Error getting all companies:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Get a company by ID
 * @route GET /api/companies/:id
 */
exports.getCompanyById = async (req, res) => {
  try {
    const { id } = req.params;

    // Query company by ID from ZeroDB
    const result = await zerodbService.queryTable(TABLE_NAME, {
      filter: { _id: id }
    });
    const rows = unwrapZeroDBResponse(result);

    // An unclaimed company is not visible here at all — it is reachable only
    // through /api/v1/companies/claim with its single-use token.
    const visible = excludePendingClaim(rows);
    const company = visible.length > 0 ? stripClaimFields(visible[0]) : null;

    if (!company) {
      return res.status(404).json({ message: 'Company not found' });
    }

    // Issue #1091: the resolved row must be the caller's own company.
    if (denyForeignCompany(req, res, company)) {
      return undefined;
    }

    res.status(200).json(company);
  } catch (error) {
    console.error('Error getting company by ID:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Update a company by ID
 * @route PUT /api/companies/:id
 */
exports.updateCompanyById = async (req, res) => {
  try {
    const { id } = req.params;
    const updateData = { ...req.body, updatedAt: new Date().toISOString() };

    // Validate CompanyType if provided
    if (updateData.CompanyType && !VALID_COMPANY_TYPES.includes(updateData.CompanyType)) {
      return res.status(400).json({
        message: `CompanyType must be one of: ${VALID_COMPANY_TYPES.join(', ')}`
      });
    }

    // Issue #1091: resolve the target BEFORE writing, then check ownership.
    //
    // The old order was update-then-fetch-then-404: the write went out first
    // and the 404 was decided from the read that followed it. So the "company
    // not found" path had already mutated the row, and an unscoped caller's
    // write to another tenant landed regardless of what was returned. Fetching
    // first makes the authorization decision precede the side effect, which is
    // the whole point — a refusal after the write is not a refusal.
    const existingResult = await zerodbService.queryTable(TABLE_NAME, {
      filter: { _id: id }
    });
    const existingRows = excludePendingClaim(unwrapZeroDBResponse(existingResult));
    const existingCompany = existingRows.length > 0 ? existingRows[0] : null;

    if (!existingCompany) {
      return res.status(404).json({ message: 'Company not found' });
    }

    if (denyForeignCompany(req, res, existingCompany)) {
      return undefined;
    }

    // Issue #1091: a company's own tenancy identity is not client-editable.
    // Letting `companyId` through would let an authorized caller re-point
    // their own company row at another tenant's identifier, which both
    // hijacks that identifier and detaches every child row that referenced
    // this one. The surrogate keys are stripped for the same reason.
    delete updateData.companyId;
    delete updateData._id;
    delete updateData.id;
    delete updateData.row_id;

    // Update in ZeroDB
    await zerodbService.updateRows(TABLE_NAME, { filter: { _id: id }, update: updateData });

    // Fetch the updated company
    const result = await zerodbService.queryTable(TABLE_NAME, {
      filter: { _id: id }
    });
    const rows = unwrapZeroDBResponse(result);

    const updatedCompany = rows.length > 0 ? stripClaimFields(rows[0]) : null;

    if (!updatedCompany) {
      return res.status(404).json({ message: 'Company not found' });
    }

    res.status(200).json(updatedCompany);
  } catch (error) {
    console.error('Error updating company:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Delete a company by ID
 * @route DELETE /api/companies/:id
 */
exports.deleteCompanyById = async (req, res) => {
  try {
    const { id } = req.params;

    // Check if company exists before deleting
    const existingResult = await zerodbService.queryTable(TABLE_NAME, {
      filter: { _id: id }
    });
    const existingRows = unwrapZeroDBResponse(existingResult);

    const existingCompany = existingRows.length > 0 ? existingRows[0] : null;

    if (!existingCompany) {
      return res.status(404).json({ message: 'Company not found' });
    }

    // Issue #1091: checked before the cascade probe, and well before any
    // deletion. This handler cascade-deletes stakeholders, equity_grants,
    // securities, valuations, documents, activities, notifications and
    // transactions under `?force=true` — the single most destructive operation
    // in the API. It is also checked before the 409 that lists which child
    // tables hold data, because that response would otherwise disclose the
    // shape of a foreign tenant's records to a caller being refused.
    if (denyForeignCompany(req, res, existingCompany)) {
      return undefined;
    }

    // T1-2: Cascade-aware delete - check for and remove child entities
    const companyId = existingCompany.companyId || id;
    const childTables = [
      'stakeholders',
      'equity_grants',
      'securities',
      'valuations',
      'documents',
      'activities',
      'notifications',
      'transactions'
    ];

    const orphanWarnings = [];
    for (const table of childTables) {
      try {
        const childResult = await zerodbService.queryTable(table, {
          filter: { companyId },
          limit: 1
        });
        const children = unwrapZeroDBResponse(childResult);
        if (children && children.length > 0) {
          orphanWarnings.push(table);
        }
      } catch (e) {
        // Table may not exist - that's fine
      }
    }

    if (orphanWarnings.length > 0 && !req.query.force) {
      return res.status(409).json({
        message: 'Company has associated data in the following tables. Use ?force=true to delete anyway.',
        associatedTables: orphanWarnings
      });
    }

    // If force=true, delete child entities first
    if (orphanWarnings.length > 0 && req.query.force === 'true') {
      for (const table of orphanWarnings) {
        try {
          await zerodbService.deleteRows(table, { filter: { companyId } });
        } catch (e) {
          console.error(`Error deleting ${table} for company ${companyId}:`, e.message);
        }
      }
    }

    // Delete the company from ZeroDB
    await zerodbService.deleteRows(TABLE_NAME, { filter: { _id: id } });

    res.status(200).json({ message: 'Company deleted' });
  } catch (error) {
    console.error('Error deleting company:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Get company by companyId (business identifier)
 * @route GET /api/companies/by-company-id/:companyId
 */
exports.getCompanyByCompanyId = async (req, res) => {
  try {
    const { companyId } = req.params;

    // Issue #1091: refuse a foreign identifier BEFORE touching the datastore.
    //
    // This endpoint takes a BUSINESS identifier, which is guessable in a way an
    // opaque surrogate key is not ('ainative-studio', 'spacetime-industries'),
    // so it was the cheapest enumeration path in the API: no id-guessing, just
    // iterate plausible company names. Deciding here, on the parameter, is safe
    // and correct for this one handler precisely because the parameter IS the
    // tenancy value being asked for — unlike the by-id handlers, where the path
    // parameter is a surrogate key and the decision must be made against the
    // resolved row instead.
    //
    // The row-level check still runs below. This is the early-out, not the gate.
    if (!isPlatformRole(req.user?.role)
        && (!req.user?.companyId || companyId !== req.user.companyId)) {
      return res.status(404).json({ message: 'Company not found' });
    }

    // Query all companies and filter in-memory (ZeroDB filters don't search inside row_data)
    //
    // Issue #1091: the empty filter here reads the ENTIRE companies table into
    // memory on every call. The in-memory `.find()` then narrows it to one row,
    // so the leak was not in what was RETURNED — it was that any authenticated
    // caller of any role could name any tenant and be handed that tenant's
    // record. The guard above closes that; the whole-table read itself remains
    // because ZeroDB cannot filter inside row_data (hence this handler's
    // existence), and is a performance problem to be fixed with an indexed
    // lookup rather than a security one now that the caller is pinned.
    // Issue #1419: this was `queryTable(TABLE_NAME, {})` with NO limit, and
    // zerodbService.queryTable defaults `limit` to 100. So the in-memory
    // `.find()` below could only ever see the first page, and any company past
    // it was reported as 404 — a NOT-FOUND ON A ROW THAT EXISTS.
    //
    // That failure is byte-identical to the row genuinely being absent, to
    // #1091's ownership early-out refusing a foreign identifier, and to a
    // pending_claim row being correctly hidden. #1419 notes this is what made
    // #1104 expensive to diagnose, and that a future fix to #1104 could be
    // tested and appear not to work.
    //
    // Made worse by the shared table (#1188): four models declare `companies`
    // (Company, Migration, integrationModel, investmentTrackerModel), so
    // migration bookkeeping consumed slots in the same page and the effective
    // capacity for real companies was BELOW 100.
    //
    // PAGED, NOT JUST WIDENED. Raising the limit to 1000 — the convention
    // elsewhere in this file's neighbours for read-then-filter-in-JS — would
    // have moved the cliff rather than removed it, leaving the same silent 404
    // waiting at a different row count.
    //
    // Stops at the first match, so the common case still costs one request:
    // continuing to page an endpoint that already has its answer is a
    // self-inflicted load problem. MAX_PAGES bounds the walk so a store that
    // ignores `skip` degrades to a 404 rather than spinning forever.
    const PAGE_SIZE = 500;
    const MAX_PAGES = 40; // 20k companies; beyond that this needs a real index
    let found = null;

    for (let page = 0; page < MAX_PAGES && !found; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const result = await zerodbService.queryTable(TABLE_NAME, {
        limit: PAGE_SIZE,
        skip: page * PAGE_SIZE
      });
      const rows = unwrapZeroDBResponse(result);
      if (!Array.isArray(rows) || rows.length === 0) break;

      // This path reads the whole table, so filtering unclaimed companies out
      // here is load-bearing, not just defence in depth.
      found = excludePendingClaim(rows).find(row => row.companyId === companyId) || null;

      // A short page means the table is exhausted.
      if (rows.length < PAGE_SIZE) break;
    }

    const company = found ? stripClaimFields(found) : null;

    if (!company) {
      return res.status(404).json({ message: 'Company not found' });
    }

    // Issue #1091: belt-and-braces against the resolved row, so this handler
    // does not depend solely on the parameter comparison above being the only
    // way the row could have been selected.
    if (denyForeignCompany(req, res, company)) {
      return undefined;
    }

    res.status(200).json(company);
  } catch (error) {
    console.error('Error getting company by companyId:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Fields the Data Wallet surfaces (issue #541). Deliberately a hand-picked
 * allowlist rather than the full company row: the wallet is a facts layer
 * for frequently-needed identity/formation info, not a generic company
 * export, and must never leak fields like stripeCustomerId or claim
 * residue just because a new field gets added to the model later.
 */
const DATA_WALLET_FIELDS = [
  'companyId', 'CompanyName', 'ein', 'TaxID', 'entityType',
  'stateOfIncorporation', 'dateOfIncorporation', 'corporationDate',
  'registeredAgentName', 'registeredAgentAddress', 'RegisteredAddress',
  'taxStatus', 'fiscalYearEnd',
];

/**
 * Roles allowed to view the Data Wallet. Issue #541: deliberately NARROWER
 * than the `read:companies` permission the underlying company-read routes
 * use (that permission also reaches investor/accountant/manager/employee/
 * client — see the file-level comment above denyForeignCompany for why
 * read:companies is that broad). EIN and registered-agent info are the
 * kind of identity data this epic's own spec says should be admin/founder-
 * only, not visible to an investor or outside accountant.
 */
const DATA_WALLET_ROLES = new Set(['super_admin', 'admin', 'founder']);

/**
 * GET /api/v1/companies/me/data-wallet
 * Issue #541: one-click access to EIN, formation docs, and other
 * frequently-needed company facts for the caller's OWN company.
 *
 * Resolves the caller's own companyId from the authenticated session
 * rather than a path parameter — the Data Wallet has no legitimate
 * cross-tenant use, so there is no id to guess or enumerate here at all.
 */
exports.getDataWallet = async (req, res) => {
  try {
    const role = String(req.user?.role || '').toLowerCase();
    if (!DATA_WALLET_ROLES.has(role)) {
      // 404, matching this file's existing anti-enumeration convention
      // (see denyForeignCompany) rather than 403, so a lower-privilege
      // caller cannot distinguish "not your role" from "no company yet".
      return res.status(404).json({ message: 'Not found' });
    }

    const companyId = req.user?.companyId;
    if (!companyId) {
      return res.status(200).json({ companyId: null, fields: {}, hasData: false });
    }

    const PAGE_SIZE = 500;
    const MAX_PAGES = 40;
    let found = null;
    for (let page = 0; page < MAX_PAGES && !found; page += 1) {
      // eslint-disable-next-line no-await-in-loop
      const result = await zerodbService.queryTable(TABLE_NAME, {
        limit: PAGE_SIZE,
        skip: page * PAGE_SIZE
      });
      const rows = unwrapZeroDBResponse(result);
      if (!Array.isArray(rows) || rows.length === 0) break;
      found = excludePendingClaim(rows).find(row => row.companyId === companyId) || null;
      if (rows.length < PAGE_SIZE) break;
    }

    if (!found) {
      return res.status(200).json({ companyId, fields: {}, hasData: false });
    }

    const fields = {};
    for (const key of DATA_WALLET_FIELDS) {
      if (found[key] !== undefined && found[key] !== null) {
        fields[key] = found[key];
      }
    }

    // Issue #541's own spec: viewing EIN must be audit-logged, same as any
    // other sensitive-field access in this codebase.
    try {
      const { securityLogger, SECURITY_EVENTS } = require('../middleware/securityAuditLogger');
      securityLogger.logAuditEvent(
        SECURITY_EVENTS.DATA_ACCESS,
        { action: 'data_wallet_view', companyId, userId: req.user?.userId || req.user?.id },
        req
      );
    } catch (auditErr) {
      // Best-effort, matches this logger's own documented contract — an
      // audit failure must never break the request being audited.
      console.warn('Data wallet audit log failed:', auditErr.message);
    }

    res.status(200).json({ companyId, fields, hasData: Object.keys(fields).length > 0 });
  } catch (error) {
    console.error('Error getting company data wallet:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Get companies by type
 * @route GET /api/companies/by-type/:type
 */
exports.getCompaniesByType = async (req, res) => {
  try {
    const { type } = req.params;

    // Validate company type
    if (!VALID_COMPANY_TYPES.includes(type)) {
      return res.status(400).json({
        message: `CompanyType must be one of: ${VALID_COMPANY_TYPES.join(', ')}`
      });
    }

    // Issue #1091: "every company of type X" is a platform-operator directory
    // query, not a per-tenant filter — there is no legitimate single-company
    // use for it, so it is not scoped down to one company, it is reserved to
    // the platform tier outright.
    //
    // This handler is currently EXPORTED BUT NOT MOUNTED (no route references
    // it, confirmed by grep over routes/ and app.js), so it is not presently
    // exploitable. It is fixed rather than left alone, and rather than deleted,
    // for the reason #949/#1009 record: an unscoped handler sitting in a
    // controller is a landmine that detonates the day someone wires a route to
    // it, and whoever does that will not re-audit its body. Deleting it would
    // change the module's export surface for a handler a route may be intended
    // to use; scoping it keeps that option open and safe.
    if (!isPlatformRole(req.user?.role)) {
      return res.status(403).json({
        message: 'Listing companies by type requires platform-operator access'
      });
    }

    // Query companies by type from ZeroDB
    const result = await zerodbService.queryTable(TABLE_NAME, {
      filter: { CompanyType: type }
    });
    const companies = excludePendingClaim(unwrapZeroDBResponse(result)).map(stripClaimFields);

    if (!companies || companies.length === 0) {
      return res.status(404).json({ message: 'No companies found for this type' });
    }

    res.status(200).json(companies);
  } catch (error) {
    console.error('Error getting companies by type:', error.message);
    res.status(500).json({ message: 'Server error' });
  }
};
