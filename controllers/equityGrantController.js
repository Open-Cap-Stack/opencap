/**
 * EquityGrant Controller
 * Issue #77: Create Equity Grant Model and Workflow
 *
 * Handles API requests for equity grant operations.
 */

const databaseAdapter = require('../services/databaseAdapter');
const equityGrantService = require('../services/equityGrantService');
const documentTemplateService = require('../services/documentTemplateService');
const { assertCompanyOwnership, assertUserOwnership, resolveTargetCompanyId, stripTenancyFields } = require('../middleware/companyScope');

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
 */
async function autoGenerateGrantDocument(savedGrant) {
  const grantType = savedGrant.grantType || 'NSO';
  const templateMapping = GRANT_TYPE_TEMPLATE_MAP[grantType];
  if (!templateMapping) return;

  // Look up stakeholder to get name/email
  let stakeholderName = 'Unknown';
  try {
    const stakeholders = await databaseAdapter.find('Stakeholder', { stakeholderId: savedGrant.employeeId });
    const stakeholder = (stakeholders || []).find(s => s.stakeholderId === savedGrant.employeeId);
    if (stakeholder) {
      stakeholderName = stakeholder.name || stakeholder.legalName || stakeholderName;
    }
  } catch (_) {
    // Continue with default name if lookup fails
  }

  // Generate document content from template
  const variables = {
    companyName: savedGrant.companyId,
    optioneeName: stakeholderName,
    numberOfShares: savedGrant.numberOfShares,
    strikePrice: savedGrant.strikePrice,
    grantDate: savedGrant.grantDate,
    vestingSchedule: savedGrant.vestingSchedule
  };

  let generatedContent = {};
  try {
    generatedContent = await documentTemplateService.generateDocument(templateMapping.templateId, variables);
  } catch (_) {
    // Template may not exist in DB yet; proceed with empty content
  }

  // Create the document record
  await databaseAdapter.create('Document', {
    name: `Stock Option Agreement — ${stakeholderName}`,
    type: 'agreement',
    category: 'legal',
    status: 'pending_signature',
    stakeholderId: savedGrant.employeeId,
    companyId: savedGrant.companyId,
    generatedFrom: templateMapping.templateId,
    grantId: savedGrant.grantId,
    content: generatedContent.content || '',
    htmlContent: generatedContent.htmlContent || ''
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

    if (grantData.numberOfShares !== undefined && grantData.numberOfShares <= 0) {
      return res.status(400).json({ error: 'numberOfShares must be a positive number' });
    }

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
    res.status(200).json(grants);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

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
 * T1-3: Added version-based optimistic locking and exercisedShares <= grantedShares invariant
 */
exports.exerciseGrant = async (req, res) => {
  try {
    const { sharesToExercise, exercisePrice, paymentMethod, notes } = req.body;

    if (!sharesToExercise || sharesToExercise <= 0) {
      return res.status(400).json({ error: 'sharesToExercise must be a positive number' });
    }

    // Issue #913: exercising writes exercisedShares and an exercise record, so
    // this is a cap-table mutation on whoever's grant the id resolves to.
    const owned = await resolveOwnedGrant(req, res);
    if (!owned) return undefined;
    const { grant, resolvedId } = owned;

    // T1-3: Enforce exercisedShares <= grantedShares invariant
    const currentExercised = grant.exercisedShares || 0;
    const grantedShares = grant.numberOfShares || 0;
    const newExercisedShares = currentExercised + sharesToExercise;

    if (newExercisedShares > grantedShares) {
      return res.status(400).json({
        error: `Cannot exercise ${sharesToExercise} shares. Only ${grantedShares - currentExercised} shares available for exercise.`,
        available: grantedShares - currentExercised,
        requested: sharesToExercise
      });
    }

    // Validate exercise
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

    // Create exercise record
    const exerciseRecord = {
      exerciseDate: new Date(),
      sharesExercised: sharesToExercise,
      exercisePrice: exercisePrice || grant.strikePrice,
      paymentMethod: paymentMethod || 'cash',
      totalCost: sharesToExercise * (exercisePrice || grant.strikePrice),
      notes
    };

    // Determine new status
    let newStatus = grant.status;
    if (newExercisedShares >= grantedShares) {
      newStatus = 'exercised';
    }

    // ZeroDB: Use read-modify-write pattern with version check
    const currentHistory = grant.exerciseHistory || [];
    const updatedHistory = [...currentHistory, exerciseRecord];

    // Issue #913 follow-up (correctness, not security): the read above goes
    // through `resolveOwnedGrant`, which resolves a `GRANT-` prefixed id into a
    // row key. This write still passed the RAW `req.params.id`, so for a
    // grantId the two disagree — the read authorized and loaded the correct
    // grant, then the write targeted an id that is not a row key.
    //
    // The failure is silent in the worst way: findByIdAndUpdate returns null,
    // nothing in this handler checks it, and the response is 200 with a `null`
    // body while `exercisedShares` and `exerciseHistory` never move. An
    // optionholder is told their exercise succeeded and the ledger disagrees.
    //
    // #1307 added the resolved id to the helper's return and used it for the
    // read; this is the matching write.
    const updatedGrant = await databaseAdapter.findByIdAndUpdate(
      'EquityGrant',
      resolvedId,
      {
        exercisedShares: newExercisedShares,
        exerciseHistory: updatedHistory,
        status: newStatus
      },
      { new: true }
    );

    // Issue #913 follow-up: the write result was never inspected, which is what
    // let the id mismatch above pass as a success. Even with the id fixed, a
    // write that returns nothing must not be reported as a completed exercise —
    // the caller would record an exercise that did not happen.
    if (!updatedGrant) {
      return res.status(500).json({ error: 'Exercise could not be recorded' });
    }

    res.status(200).json(updatedGrant);
  } catch (error) {
    // T1-3: Handle version conflict from optimistic locking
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
