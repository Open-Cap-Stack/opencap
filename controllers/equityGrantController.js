/**
 * EquityGrant Controller
 * Issue #77: Create Equity Grant Model and Workflow
 *
 * Handles API requests for equity grant operations.
 */

const databaseAdapter = require('../services/databaseAdapter');
// Issue #1261: exerciseGrant delegates the ledger write to the model's
// recordExercise rather than carrying a second copy of the same rules.
const EquityGrant = require('../models/EquityGrant');
const equityGrantService = require('../services/equityGrantService');
const grantAgreementService = require('../services/grantAgreementService');
const { assertCompanyOwnership, assertUserOwnership, resolveTargetCompanyId, stripTenancyFields } = require('../middleware/companyScope');
const { refuseNonScalarQueryParams } = require('../utils/queryScalars');

// Valid status values
const VALID_STATUSES = ['pending', 'approved', 'active', 'exercised', 'cancelled', 'expired'];

// Grant type to document template mapping
const GRANT_TYPE_TEMPLATE_MAP = {
  NSO: { templateId: 'TMPL-MPZ0NKFV-41ABB149', docName: 'Stock Option Agreement (NSO)' },
  ISO: { templateId: 'TMPL-MPZ0NKFV-41ABB149', docName: 'Stock Option Agreement (ISO)' },
  RSU: { templateId: 'TMPL-MPZ0NKFV-41ABB149', docName: 'Restricted Stock Unit Agreement' }
};

/**
 * Auto-generate a stock option agreement document after equity grant creation.
 * Runs asynchronously so it does not block the grant creation response.
 *
 * Issue #2256: the previous implementation produced an empty, "Unknown"-named
 * shell on every real grant. Two defects, both fixed by delegating to
 * grantAgreementService:
 *
 *   1. Grantee name resolved with a single-id-shape stakeholder lookup, so a
 *      grant whose `employeeId` holds the stakeholder's `_id`/`row_id` rather
 *      than its `stakeholderId` (#1064/#1784) fell back to "Unknown" even
 *      though the stakeholder exists. The service reuses the same three-shape
 *      index withEmployeeNames already relies on.
 *
 *   2. The template referenced by `generatedFrom` has no seed, so
 *      generateDocument threw "Template not found", the bare catch swallowed
 *      it, and content/htmlContent persisted as "". The service renders a
 *      built-in agreement with the real grant values whenever the DB template
 *      is missing or renders empty, so the stored document always has a body.
 */
async function autoGenerateGrantDocument(savedGrant) {
  const grantType = savedGrant.grantType || 'NSO';
  const templateMapping = GRANT_TYPE_TEMPLATE_MAP[grantType];
  if (!templateMapping) return;

  const agreement = await grantAgreementService.buildGrantAgreement(savedGrant, {
    templateId: templateMapping.templateId
  });

  // The document name carries the grantee's real name when the stakeholder
  // exists; "Unknown" is used only when no stakeholder can be resolved at all.
  const granteeName = agreement.granteeName || 'Unknown';

  // Issue #2261: render the agreement to a real PDF and store it as a
  // company-scoped ZeroDB artifact, then reference it on the document record so
  // the document is genuinely downloadable/previewable with a real size — not
  // inline text only. The store is non-blocking and non-fatal: a null return
  // (render or upload failure) leaves the document with its inline body, which
  // is still a valid, readable agreement. The artifact fields are spread in
  // only when present, so a failed upload does not overwrite them with nulls.
  const artifact = await grantAgreementService.storeGrantAgreementArtifact(
    agreement,
    savedGrant,
    { granteeName: agreement.granteeName, uploadedBy: savedGrant.createdBy }
  );

  const artifactFields = artifact
    ? {
        fileId: artifact.fileId,
        artifactId: artifact.artifactId,
        fileKey: artifact.fileKey,
        size: artifact.size,
        fileSize: artifact.size,
        mimeType: artifact.mimeType,
        contentType: artifact.mimeType,
        fileName: artifact.fileName,
        fileContentBase64: artifact.fileContentBase64
      }
    : {};

  await databaseAdapter.create('Document', {
    name: `Stock Option Agreement — ${granteeName}`,
    type: 'agreement',
    category: 'legal',
    status: 'pending_signature',
    stakeholderId: savedGrant.employeeId,
    companyId: savedGrant.companyId,
    generatedFrom: templateMapping.templateId,
    grantId: savedGrant.grantId,
    content: agreement.content || '',
    htmlContent: agreement.htmlContent || '',
    ...artifactFields
  });
}

/**
 * Resolve a grant lookup ID — if it looks like a grantId (GRANT-...), find the
 * internal _id first. Otherwise assume it's already an _id or row_id.
 */
async function resolveGrantId(id) {
  if (id && id.startsWith('GRANT-')) {
    const results = await databaseAdapter.find('EquityGrant', { grantId: id });
    // ZeroDB does substring matching — post-filter for exact grantId match
    const exact = (results || []).find(r => r.grantId === id);
    if (exact) return exact._id || exact.row_id || exact.id;
  }
  return id;
}

/**
 * Issue #913: resolve a grant by id and confirm it belongs to the caller's
 * company, before reading, writing or exercising it.
 *
 * Five handlers in this file fetched the grant (or, in updateGrantStatus's
 * case, did not even fetch it) and then acted with no tenancy check:
 * updateGrantStatus, exerciseGrant, getVestingSchedule, calculateEquityValue
 * and getGrantsByEmployee. Their siblings getEquityGrantById/updateEquityGrant/
 * deleteEquityGrant all called assertCompanyOwnership, so the rule was present
 * in this very file and these five simply did not use it.
 *
 * updateGrantStatus is the worst of them: it went straight to
 * findByIdAndUpdate with no read at all, so it could approve, activate or
 * CANCEL another company's equity grant — and `cancelled` writes a
 * cancellationDate and reason onto a live equity instrument.
 *
 * exerciseGrant is the second worst: exercising writes exercisedShares and an
 * exercise record against someone else's grant, which is a cap-table mutation
 * rather than a status flag.
 *
 * Returns the grant when access is allowed; otherwise the response has already
 * been sent (404 absent, 403 cross-company) and the caller must return.
 */
const resolveOwnedGrant = async (req, res) => {
  const resolvedId = await resolveGrantId(req.params.id);
  const grant = await databaseAdapter.findById('EquityGrant', resolvedId);
  if (!grant) {
    res.status(404).json({ message: 'Equity grant not found' });
    return null;
  }
  if (!assertCompanyOwnership(req, res, grant)) return null;
  // The resolved id is attached so callers writing by id do not resolve twice
  // and risk resolving to a different row than the one just authorized.
  return { grant, resolvedId };
};

/**
 * Create a new equity grant
 */
exports.createEquityGrant = async (req, res) => {
  try {
    // Issue #913 follow-up: this was `req.user?.companyId || req.body.companyId`.
    // #1307 closed the read-side IDOR on this controller but left the create
    // path alone, so the write-side mirror stayed open: for a caller whose
    // token carries no company scope, the fallback handed the decision to the
    // request body and the grant landed in whatever company the caller named.
    //
    // Planting is worse than reading. The row then legitimately belongs to the
    // victim's tenant — it passes every subsequent ownership check, counts
    // toward their fully-diluted share count, and appears on their cap table.
    //
    // The removed comment claimed companyId was "preferred but not required"
    // so the frontend could work without it in the JWT. That tolerance is what
    // made untenanted grants possible, and since #970 denies rows with no
    // determinable tenancy to every role but super_admin, creating more of them
    // only produces records nobody can reach. Fail closed instead.
    const targetCompanyId = resolveTargetCompanyId(req);
    if (!targetCompanyId) {
      return res.status(403).json({ message: 'No company scope — access denied' });
    }

    const grantData = {
      // Issue #1203: the #913/#1313 fix above closed the override — a caller can
      // no longer NAME the tenant — but left the spread unscrubbed, so the five
      // non-literal spellings resourceCompanyId reads (company_id,
      // ownerCompany, ownerCompanyId, ParentCompanyID, parentCompanyId) still
      // rode onto the row from req.body. The explicit companyId below wins by
      // key order for the literal spelling only; the others are additional
      // fields, not overridden ones, and the read side honours any of them. So
      // a body of { ownerCompany: '<victim>' } produced a grant whose tenancy
      // resolves to the victim under resourceCompanyId's alias order even
      // though companyId itself is correct.
      //
      // Stripping all six means correctness stops depending on where a key
      // sits in an object literal. Platform roles keep the ability to move a
      // record deliberately.
      //
      // On the 403 above: #1321 (filed from the #1203 sweep) records that a
      // self-signup account currently has NO way to acquire a companyId —
      // #1197 correctly removed the PUT /auth/profile write, POST /companies
      // does not link its creator, and companyClaimController only links an
      // email with no existing account. So failing closed here is visible
      // rather than silent, which is the better of two bad options, but it is
      // a real cost until #1321 lands. Kept deliberately, not inherited.
      ...stripTenancyFields(req.body, req.user),
      companyId: targetCompanyId,
      grantId: req.body.grantId || equityGrantService.generateGrantId(),
      status: req.body.status || 'pending'
    };

    // Issue #2273: reject an incomplete body with a 400 BEFORE creating a row,
    // the same contract POST /digital-signatures already honours. Previously the
    // only guard here was `numberOfShares <= 0` (and only when the field was
    // present), so an empty `{}` persisted a junk grant with null
    // employeeId/grantType/numberOfShares that still counted on the cap table.
    //
    // Validation lives in the service (thin controller): the synchronous
    // field-level check first, then the DB-backed "employeeId resolves to a
    // stakeholder in THIS company" check. Both throw a 'Validation error: …'
    // that the catch below turns into the field-level 400 — no new branch.
    equityGrantService.validateCreateInput(grantData);
    await equityGrantService.assertEmployeeIsCompanyStakeholder(targetCompanyId, grantData.employeeId);

    const savedGrant = await databaseAdapter.create('EquityGrant', grantData);

    // Non-blocking: auto-generate stock option agreement document
    Promise.resolve().then(async () => {
      await autoGenerateGrantDocument(savedGrant);
    }).catch(console.error);

    res.status(201).json(savedGrant);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Issue #903: attach the employee's NAME to each grant.
 *
 * THE BUG. The admin Employee Equity list showed a raw UUID instead of a name
 * for most rows, and `getEquityGrants` was simply
 *
 *     const grants = await databaseAdapter.find('EquityGrant', query);
 *     res.status(200).json(grants);
 *
 * with no name resolution anywhere, and `createEquityGrant` never denormalising
 * one onto the row either. So the response carried `employeeId` and nothing
 * else identifying a person, for EVERY row.
 *
 * That explains the part of #903 that looked like a data defect — "it's
 * inconsistent, 4 of 6 rows are broken". A freshly-created grant rendered as
 * "Karsten Wade" only because the browser still held the name from the dropdown
 * it had just submitted; a reload would have shown a UUID there too. The
 * "broken" rows were the normal case.
 *
 * `employeeId` holds a STAKEHOLDER id — that is #687's own finding ("Karsten
 * Wade's equity grant used employeeId=f321a619, his stakeholder id, not his
 * userId"), and createEquityGrant already looks stakeholders up that way.
 *
 * RESOLVED ON READ, not denormalised onto the grant. A name copied at grant
 * time goes stale the moment someone is renamed, and an equity grant is a
 * record people keep for a decade.
 *
 * ONE scoped read plus an in-memory index, not a lookup per grant: N+1 on a
 * cap-table list is how a page that works at 6 rows times out at 600.
 *
 * NEVER FAILS THE REQUEST. The grants are the data; names are an enrichment.
 * Returning no names beats taking the cap table offline because a secondary
 * lookup failed — and beats returning a WRONG name, so a row whose employee
 * cannot be resolved is returned with no `employeeName` rather than dropped or
 * guessed at. Dropping it would make an equity grant vanish from the cap table
 * to fix a display problem.
 *
 * @param {Array}  grants    - rows already scoped to `companyId`
 * @param {string} companyId - the caller's resolved company
 */
async function withEmployeeNames(grants, companyId) {
  const rows = Array.isArray(grants) ? grants : [];
  if (rows.length === 0 || !companyId) return rows;

  let stakeholders = [];
  try {
    stakeholders = await databaseAdapter.find('Stakeholder', { companyId });
  } catch (error) {
    console.error('[equityGrant #903] name resolution failed:', error.message);
    return rows;
  }

  // Exact comparison on both the id AND the company. ZeroDB substring-matches
  // string fields on reads (#979), so 'orphan-id' would otherwise be satisfied
  // by another company's 'orphan-id-extra' — which would print a rival's
  // employee names onto this company's cap table.
  //
  // Issue #1064: a grant's `employeeId` does not always hold the
  // `stakeholderId`. GRANT-MQ0ERXAR-4ABE6A70 stores Ayori Selassie's ZeroDB
  // `row_id` (87c8e6e8-…), which equals neither her `stakeholderId`
  // (stakeholder_5003b910-…) nor her `_id` (189ac208-…). Keying the index on
  // `stakeholderId` alone left her grant — live 25,000-share equity — rendering
  // as "Unknown Grantee". This is the recurring row_id-vs-_id family (#1784):
  // `databaseAdapter.find('Stakeholder', …)` returns each row as
  // `{ ...row_data, row_id }`, so every stakeholder object carries all three
  // shapes. Index the name under each present id shape — `stakeholderId`,
  // `_id`, and `row_id` — which is exactly the three keys the frontend's own
  // lookup already checks. The exact-company guard is applied BEFORE any key is
  // added, so the broader matching never widens the #979 cross-company leak.
  const nameById = new Map();
  for (const s of (Array.isArray(stakeholders) ? stakeholders : [])) {
    if (!s?.name) continue;
    if (String(s.companyId ?? '') !== String(companyId)) continue;
    for (const idShape of [s.stakeholderId, s._id, s.row_id]) {
      if (idShape === undefined || idShape === null || idShape === '') continue;
      nameById.set(String(idShape), s.name);
    }
  }

  return rows.map((grant) => {
    const name = nameById.get(String(grant?.employeeId ?? ''));
    // Only the name. An email is extra PII this list does not render, so it is
    // not added to a payload that never carried it.
    return name ? { ...grant, employeeName: name } : grant;
  });
}

/**
 * Get all equity grants with optional filtering
 */
exports.getEquityGrants = async (req, res) => {
  try {
    const query = {};

    // Scope by companyId: prefer explicit query param, fall back to the
    // authenticated user's companyId so users only see their own data.
    // A falsy companyId must mean "return nothing" — leaving it off the query
    // produced an unconstrained read across every company (see #834).
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) return res.status(200).json([]);
    query.companyId = companyId;

    // Apply filters from query params
    // Issue #1442: Express parses `?status[$ne]=x` into an OBJECT, and these
    // filters forward req.query straight into the query. Refuse non-scalars
    // rather than stripping the operator — stripping leaves an empty object
    // behind, which constrains nothing and WIDENS the result set (#1033).
    if (refuseNonScalarQueryParams(req, res, ['employeeId', 'status', 'grantType'])) return;

    if (req.query.employeeId) {
      query.employeeId = req.query.employeeId;
    }
    if (req.query.status) {
      query.status = req.query.status;
    }
    if (req.query.grantType) {
      query.grantType = req.query.grantType;
    }

    const grants = await databaseAdapter.find('EquityGrant', query);

    // Issue #2259: employee self-service privacy. getEquityGrantById already
    // refuses a plain `employee` any grant that is not their own (via
    // assertUserOwnership), but the LIST read was scoped only by companyId — so
    // an invited employee calling GET /equity-grants received EVERY grant in the
    // company, i.e. the whole ESOP, which is exactly the cross-employee exposure
    // the Gcore "employee-level data privacy" requirement forbids.
    //
    // Issue #2265: #2259 narrowed to the caller's own grants but keyed the
    // self-match on `g.userId || g.employeeId === req.user.userId`. Grants carry
    // no userId, and `employeeId` holds the STAKEHOLDER id (#687) — never the
    // `user_…` id — so the filter matched NOTHING and an employee saw zero of
    // their OWN grants too. The isolation half of #2259 was right; the "see your
    // own" half was broken.
    //
    // Resolve the caller to their stakeholder id-shapes (by email, within their
    // own company) and match grants by `employeeId`/`row_id`/`stakeholderId` —
    // the same email → stakeholder → employeeId linkage employeeSelfServiceController
    // uses for GET /api/v1/me/equity (#1173/#1380). Scoped strictly to role
    // 'employee' so no privileged role's view changes, and the service returns
    // an EMPTY set on no match, so deny-on-indeterminate still holds: an employee
    // sees none of other employees' grants, nor an unassigned row.
    let scopedGrants = grants;
    if (req.user?.role === 'employee') {
      const idShapes = await equityGrantService.resolveEmployeeStakeholderIdShapes(
        req.user.email,
        companyId
      );
      scopedGrants = equityGrantService.filterGrantsForEmployee(grants, idShapes);
    }

    const named = await withEmployeeNames(scopedGrants, companyId);
    res.status(200).json(withVesting(named));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Issue #2270: attach the ACTUAL vested position to each grant on the LIST read.
 *
 * Before this, GET /api/v1/equity-grants returned rows with `vestedShares`,
 * `vestedPercentage` and `monthsElapsed` all null — so the admin Employee Equity
 * list and the /vesting "Vested %" bar showed 0% even for grants years past
 * their cliff. The computation is delegated to the shared grantVestingService
 * (the same one GET /api/v1/me/equity uses), so the two endpoints cannot
 * disagree.
 *
 * Thin by design: the controller only maps the service's result onto each row.
 * Enrichment NEVER fails the request — a row whose vesting cannot be computed is
 * returned unchanged rather than dropped, the same posture as withEmployeeNames.
 *
 * @param {Array} grants - rows already scoped and name-enriched
 * @returns {Array} the rows with vesting fields populated
 */
function withVesting(grants) {
  const rows = Array.isArray(grants) ? grants : [];
  const asOf = new Date();
  return rows.map((grant) => {
    try {
      const v = equityGrantService.calculateVestedShares(grant, asOf);
      return {
        ...grant,
        vestedShares: v.vestedShares,
        vestedPercentage: v.vestedPercentage,
        unvestedShares: v.unvestedShares,
        monthsElapsed: v.monthsElapsed
      };
    } catch {
      return grant;
    }
  });
}

/**
 * Get a single equity grant by ID
 */
exports.getEquityGrantById = async (req, res) => {
  try {
    const lookupId = await resolveGrantId(req.params.id);
    const grant = await databaseAdapter.findById('EquityGrant', lookupId);
    if (!grant) {
      return res.status(404).json({ message: 'Equity grant not found' });
    }
    if (!assertCompanyOwnership(req, res, grant)) return;

    // Employee self-service: employees may only view their own grant
    if (req.user?.role === 'employee') {
      const userIdField = grant.userId ? 'userId' : 'employeeId';
      if (!assertUserOwnership(req, res, grant, userIdField)) return;
    }

    res.status(200).json(grant);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update an equity grant
 */
exports.updateEquityGrant = async (req, res) => {
  try {
    // Issue #1202: this was `if (existing && !assertCompanyOwnership(...))`,
    // which made the check conditional on the pre-fetch succeeding while the
    // write below ran regardless. Read as a truth table, the guard fired only
    // on `existing && NOT-owned` — so "could not find the grant" silently
    // became "no authorization required", and the update was attempted anyway.
    // #978 documents `_id`/`row_id` mismatches letting a `findById` miss a row
    // other accessors reach, which is the miss-then-hit precondition.
    //
    // resolveOwnedGrant (added for #913) already does resolve-then-authorize
    // unconditionally and returns the resolved id, so these two handlers reuse
    // it rather than carrying a third local variant of the same rule — the
    // #984 lesson: one definition, so the next correction reaches every caller.
    const owned = await resolveOwnedGrant(req, res);
    if (!owned) return undefined;

    // Issue #1168: the ownership check above answers "may this caller edit this
    // grant?" — not "may this caller change which company owns it?". req.body
    // went straight into the write, so a legitimate owner could reassign a real
    // equity instrument (share count, vesting terms, employee attribution) to
    // another company. The move is self-legitimising: afterwards every
    // ownership comparison agrees the new company owns it.
    const grant = await databaseAdapter.findByIdAndUpdate(
      'EquityGrant',
      owned.resolvedId,
      stripTenancyFields(req.body, req.user),
      { new: true }
    );
    if (!grant) {
      return res.status(404).json({ message: 'Equity grant not found' });
    }
    res.status(200).json(grant);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Delete an equity grant
 */
exports.deleteEquityGrant = async (req, res) => {
  try {
    // Issue #1202: unconditional, and ahead of an irreversible delete. See the
    // longer note in updateEquityGrant for why the `existing &&` form was a
    // bypass rather than a defensive nicety.
    const owned = await resolveOwnedGrant(req, res);
    if (!owned) return undefined;

    const grant = await databaseAdapter.findByIdAndDelete('EquityGrant', owned.resolvedId);
    if (!grant) {
      return res.status(404).json({ message: 'Equity grant not found' });
    }
    res.status(200).json({ message: 'Equity grant deleted' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Update grant status (approve, activate, cancel, etc.)
 */
exports.updateGrantStatus = async (req, res) => {
  try {
    const { status, cancellationReason } = req.body;

    // Validate status
    if (!VALID_STATUSES.includes(status)) {
      return res.status(400).json({
        error: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}`
      });
    }

    const updateData = { status };

    // Add status-specific fields
    if (status === 'approved') {
      updateData.approvedDate = new Date().toISOString();
      updateData.approvedBy = req.body.approvedBy || req.user?.userId;
    } else if (status === 'cancelled') {
      updateData.cancellationDate = new Date().toISOString();
      updateData.cancellationReason = cancellationReason;
    }

    // Issue #913: this wrote with NO read and NO ownership check, so it could
    // approve, activate or cancel another company's grant. Authorize first,
    // and write by the id that authorization resolved.
    const owned = await resolveOwnedGrant(req, res);
    if (!owned) return undefined;

    const grant = await databaseAdapter.findByIdAndUpdate(
      'EquityGrant',
      owned.resolvedId,
      updateData,
      { new: true }
    );

    if (!grant) {
      return res.status(404).json({ message: 'Equity grant not found' });
    }

    res.status(200).json(grant);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Exercise shares from a grant
 *
 * Issue #1261: this handler's header used to claim "Added version-based
 * optimistic locking and exercisedShares <= grantedShares invariant". The
 * invariant was real; the locking was not — no version field was read, compared
 * or written anywhere in the function, and the write filter was a bare id with
 * no conditional clause. A reviewer trusting that comment would not go looking
 * for the race it claimed was already closed, which is precisely the
 * "comment asserts a protection the code doesn't implement" trap #1002/#984
 * warn about. The claim is deleted rather than reworded.
 *
 * The body used to be a SECOND, independent read-validate-write against the
 * same exercisedShares/exerciseHistory fields as EquityGrant.recordExercise:
 * its own overshoot check against a stale read, its own rebuild of the whole
 * history array, its own price derivation. Two consequences:
 *
 *  - The same lost-update race as the model helper: two concurrent exercises
 *    both passed the ceiling check, and the second `$set` of the whole history
 *    array erased the first event from the permanent ledger.
 *  - #1234's exercisePrice fix landed in the model helper only, so THIS path
 *    still did `exercisePrice || grant.strikePrice` — preferring the CALLER's
 *    price over the grant's own, writing a client-chosen figure into the ledger
 *    that Form 3921 and cost basis are built from. A second entry point to a
 *    rule is how the fix for that rule gets missed.
 *
 * Both are fixed the same way: delegate to the one shared helper instead of
 * re-deriving the rules here. recordExercise owns the ceiling check, the price
 * (always the grant's strikePrice, never the caller's), the append-merge of
 * history, the derived total, and the retry/verify loop. `exercisePrice` is no
 * longer read from the body at all, so a caller cannot influence it even by
 * sending it.
 */
exports.exerciseGrant = async (req, res) => {
  try {
    const { sharesToExercise, paymentMethod, notes } = req.body;

    if (!sharesToExercise || sharesToExercise <= 0) {
      return res.status(400).json({ error: 'sharesToExercise must be a positive number' });
    }

    // Issue #913: exercising writes exercisedShares and an exercise record, so
    // this is a cap-table mutation on whoever's grant the id resolves to.
    const owned = await resolveOwnedGrant(req, res);
    if (!owned) return undefined;
    const { grant } = owned;

    // Vesting/window/status rules stay here: they are about whether THIS
    // caller may exercise now, not about how the ledger is written.
    const validation = equityGrantService.validateExercise(
      grant,
      sharesToExercise,
      new Date()
    );

    if (!validation.valid) {
      return res.status(400).json({
        error: validation.errors.join('; '),
        details: validation
      });
    }

    // Issue #1261: the single write path. recordExercise re-reads the grant
    // immediately before writing, append-merges onto the freshly-read history,
    // derives exercisedShares from that array, verifies its own entry survived,
    // and retries a lost race rather than reporting a success that is not in
    // the ledger. It keys on the grant's business id, which is what the row
    // carries — resolveOwnedGrant above has already authorized this grant.
    await EquityGrant.recordExercise(grant.grantId, {
      sharesExercised: sharesToExercise,
      paymentMethod,
      notes,
      exerciseDate: new Date().toISOString()
    });

    // Answer with the grant as it now stands. recordExercise returns ZeroDB's
    // modified-count object rather than the row (the #961/#969 shape), so a
    // re-read is required to avoid handing the client a count object as a grant.
    const updatedGrant = await databaseAdapter.findById('EquityGrant', owned.resolvedId);
    if (!updatedGrant) {
      return res.status(500).json({ error: 'Exercise could not be recorded' });
    }

    res.status(200).json(updatedGrant);
  } catch (error) {
    // Issue #1261: recordExercise's own ceiling check, evaluated against the
    // state as re-read at write time. This is the authoritative refusal — the
    // handler no longer pre-checks against a stale snapshot — so it must reach
    // the caller as a 400, not a 500.
    if (/more shares than available/.test(error.message || '')) {
      return res.status(400).json({ error: error.message });
    }

    // A contended exercise that lost its retries. 409 so the client can retry.
    if (error.code === 'VERSION_CONFLICT') {
      return res.status(409).json({
        error: 'Concurrent modification detected. Please retry the exercise.',
        code: 'VERSION_CONFLICT'
      });
    }
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get all grants for a specific employee
 */
exports.getGrantsByEmployee = async (req, res) => {
  try {
    // Issue #913: this queried by employeeId alone, with no company term — so
    // any caller the route admits could list another company's grants for an
    // employee id they guessed or read elsewhere. A list, not a record, so the
    // company goes in the query (and is re-asserted after, since ZeroDB
    // substring-matches string fields — #979).
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) return res.status(200).json([]);

    const grants = await databaseAdapter.find('EquityGrant', {
      employeeId: req.params.employeeId,
      companyId
    });
    res.status(200).json(
      (grants || []).filter(g => String(g.companyId || '') === String(companyId))
    );
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get available grant templates
 */
exports.getGrantTemplates = async (req, res) => {
  try {
    const templates = equityGrantService.getGrantTemplates();
    res.status(200).json(templates);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Create a grant from a template
 */
exports.createGrantFromTemplate = async (req, res) => {
  try {
    const { templateName, ...grantData } = req.body;

    // Validate template exists
    const templates = equityGrantService.getGrantTemplates();
    const template = templates.find(t => t.name === templateName);

    if (!template) {
      return res.status(400).json({
        error: 'Template not found',
        availableTemplates: templates.map(t => t.name)
      });
    }

    // Issue #913 follow-up: this path set no companyId WHATSOEVER and spread
    // `grantData` (the request body minus templateName) straight into the
    // write. Two problems from one omission: a caller could name another
    // company and plant a grant there, and a caller who named none created an
    // untenanted row that #970 now denies to every role but super_admin — a
    // grant nobody can read, update or delete.
    const targetCompanyId = resolveTargetCompanyId(req);
    if (!targetCompanyId) {
      return res.status(403).json({ message: 'No company scope — access denied' });
    }

    // Apply template to grant data
    const fullGrantData = equityGrantService.applyTemplate(templateName, grantData);

    // Create the grant. companyId is applied AFTER the template spread so
    // neither the request body nor a future template field can override the
    // server-pinned scope.
    const savedGrant = await databaseAdapter.create('EquityGrant', {
      ...fullGrantData,
      companyId: targetCompanyId
    });
    res.status(201).json(savedGrant);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Get vesting schedule calculation for a grant
 */
exports.getVestingSchedule = async (req, res) => {
  try {
    // Issue #913.
    const owned = await resolveOwnedGrant(req, res);
    if (!owned) return undefined;
    const { grant } = owned;

    const asOfDate = req.query.asOfDate ? new Date(req.query.asOfDate) : new Date();
    const vestingInfo = equityGrantService.calculateVestedShares(grant, asOfDate);
    const exercisableInfo = equityGrantService.calculateExercisableShares(grant, asOfDate);

    res.status(200).json({
      grantId: grant.grantId,
      asOfDate,
      ...vestingInfo,
      ...exercisableInfo,
      vestingSchedule: grant.vestingSchedule
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Get grant summary for an employee
 */
exports.getEmployeeGrantSummary = async (req, res) => {
  try {
    // Issue #913 follow-up: #1307 scoped the sibling `getGrantsByEmployee` to
    // the caller's company and left this one, which is the same leak one call
    // deeper. It handed `req.params.employeeId` to a service that queried
    // `{ employeeId }` with no company filter.
    //
    // `employeeId` is a caller-supplied opaque string, not a scoped reference:
    // nothing stops two companies using the same identifier, and an attacker
    // needs only to guess one rather than find an existing collision. What
    // came back was aggregate share and exercise totals — compensation data in
    // summary form rather than raw rows, which is no less sensitive.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ message: 'No company scope — access denied' });
    }

    const summary = await equityGrantService.getGrantSummary(req.params.employeeId, companyId);
    res.status(200).json(summary);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Calculate equity value for a grant
 */
exports.calculateEquityValue = async (req, res) => {
  try {
    const { currentPrice } = req.query;

    if (!currentPrice) {
      return res.status(400).json({ error: 'Current price is required' });
    }

    // Issue #913.
    const owned = await resolveOwnedGrant(req, res);
    if (!owned) return undefined;
    const { grant } = owned;

    const valueInfo = equityGrantService.calculateTotalEquityValue(
      grant,
      parseFloat(currentPrice)
    );

    res.status(200).json({
      grantId: grant.grantId,
      ...valueInfo
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};
