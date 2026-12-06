/**
 * Valuation409A Controller
 * Feature: Issue #59 - Create 409A Valuation Request System
 *
 * Handles API endpoints for 409A valuation requests.
 */
const Valuation409A = require('../models/Valuation409A');
const { VALUATION_409A_REVIEW_CENTS, PLATFORM_CURRENCY } = require('../config/pricing');
const {
  resolveTargetCompanyId,
  isCompanyScopeSatisfied,
  ADMIN_ROLES,
  // Issue #1208: #897 answered "may this caller touch this valuation?" on every
  // single-record handler here. updateValuation never answered the second
  // question — "may this caller change which company OWNS it?".
  stripTenancyFields,
  // Issue #1852: reads a row's tenancy under all six #970 spellings. Needed
  // because Document declares `ownerCompany` while its create path writes
  // `companyId` — see assertDocumentInValuationCompany below.
  resourceCompanyId,
} = require('../middleware/companyScope');

// Issue #2229: emit audit-trail activity records on mutations. Never throws.
const { logActivityFromReq } = require('../services/activityLogService');

const isAdminRole = (role) => ADMIN_ROLES.has(String(role || '').toLowerCase());

/**
 * Issue #897: this file had no company-ownership check anywhere — not on the
 * single-record handlers, which looked a valuation up by valuationId alone, and
 * not on the company-scoped list, which trusted a path param without ever
 * comparing it to the caller's own company.
 *
 * The route gates are hasRole(['super_admin','admin','founder','accountant']),
 * so a founder or accountant at Company A reached every one of them with
 * nothing but a known or guessed valuationId. 409A data is unusually sensitive:
 * it discloses the fair market value options are priced against, the valuation
 * firm's contact details, and — through downloadPDF, which sources ShareClass
 * and EquityGrant rows from the VALUATION's companyId rather than the caller's
 * — the company's full option-pool cap table.
 *
 * Same fix shape as #847 (board records), #876 (security issuances) and #894.
 *
 * Returns true when access is allowed. Otherwise it has already sent the
 * response, using this controller's { success, error } envelope.
 *
 * 404 rather than 403 on a cross-company record, so these endpoints cannot be
 * used to probe which valuationIds exist at other companies — the ids are
 * guessable, and the mere existence of a company's 409A is itself a signal.
 *
 * Issue #984: the decision is delegated to isCompanyScopeSatisfied so this
 * file cannot drift from the shared rule again. It previously inlined
 * `if (valuation?.companyId && ...)`, which allowed every caller through when
 * companyId was falsy; #970 fixed that rule in middleware/companyScope.js but
 * this copy kept the old conditional while the corrected #970 paragraph was
 * pasted into the comment above it. Only the 404 envelope stays local.
 */
/**
 * Issue #1852 — the OTHER caller-supplied id on `addDocument`.
 *
 * #897 guarded `valuationId` thoroughly. `documentId` arrived in the same
 * request body and reached `Valuation409A.addDocument` unvalidated, which
 * pushes it verbatim onto the valuation's `documents` array — the array
 * `valuationAuditService` builds a 409A compliance timeline from. Same shape as
 * #1729/#1771/#1821: a handler that proves one caller-supplied id while a
 * second id-shaped field in the same request is never looked at.
 *
 * ## RESOLUTION IS THE HARD PART HERE, not the comparison
 *
 * The obvious guard — `Document.findByDocumentId(documentId)` — would reject
 * EVERY legitimate document, and fail-closed, which reads as a working
 * security control. #1764/#1798 established why:
 * `controllers/documentController.js:229-244` stores the generated id under
 * `id` and `_id` and never under a `documentId` key, so no API-created document
 * row has the column that lookup filters on. What a client actually holds is
 * `id` (= `row_id || row_data.id`), because every document read path unwraps
 * with `idFields: ['id','_id']`.
 *
 * So this mirrors #1798's `findDocumentForRoom` resolution order — `id`, then
 * `row_id`, then `_id`, with the legacy `documentId` lookup LAST rather than
 * dropped, so a row that does carry one still resolves. `Document.findById` is
 * not usable: it tries `_id` only and never `row_id`, so it misses rows from
 * the raw-insert path (`mercuryImportController.js:106`).
 *
 * WIDENING RESOLUTION IS NOT WIDENING ACCESS. The company comparison runs on
 * whatever is found, so a caller naming another tenant's document is still
 * refused — the distinction #1142 shows is easy to lose.
 *
 * ## Tenancy must be read via the alias list, not `companyId`
 *
 * `models/Document.js:47` declares **`ownerCompany`**, while the create path
 * writes **`companyId`**. A literal comparison against either alone is wrong
 * for half the rows, so `isCompanyScopeSatisfied` (#984) does the reading — it
 * covers all six #970 spellings and denies undeterminable tenancy.
 *
 * Compared against the VALUATION's company, not the caller's, so a platform
 * admin attaching a document to company X's valuation still cannot attach
 * company Y's document: that would be an inconsistent compliance record
 * whoever creates it. This is a consistency check; the access decision is
 * `assertValuationOwnership` below.
 *
 * 404 with an identical body for "not found" and "another company's", so this
 * is not an oracle for which document ids exist at other companies.
 *
 * ## Issue #1863: three responses this used to collapse into that one 404
 *
 * All three were already fail-CLOSED — #1863 changed no allow/deny outcome.
 * What they collapsed was the REASON, and for one of them that is the exact
 * conflation #1082 exists to prevent.
 *
 * 1. **An unreachable `documents` table answered "Document not found".**
 *    `queryTable` resolves a MARKED empty array for a missing table or a
 *    transport failure (`zerodbRowUnwrap.markRowsFailed`, non-enumerable so
 *    `.length` is unchanged), and testing only `if (!document)` cannot see it.
 *    `assertRealRows`'s own docblock is about this: "An empty result here
 *    means the request did not reach a table, NOT that the table is empty."
 *    A caller told "Document not found" retries with a DIFFERENT id; one told
 *    the lookup failed retries the SAME request. Now 503.
 *
 *    THE MARKER IS NOT VISIBLE THROUGH `findOne`. Measured, because it is the
 *    kind of thing that reads as working: `ZeroDBModel.findOne` returns a row
 *    or `null`, so the marker — which lives on the ARRAY `find` returns — is
 *    discarded. `Document.find({id}, {limit:1})` keeps it
 *    (`queryDidFail(rows) === true`), `Document.findOne({id})` does not
 *    (`null`). So the probe below is `find`, not `findOne`, and that is
 *    load-bearing rather than stylistic.
 *
 *    THE PROBE RUNS LAST, on the not-found path only, and is `typeof`-guarded.
 *    Both details were forced by measurement rather than chosen. Hoisting it
 *    ahead of resolution made it a hard dependency of every suite that loads
 *    this controller, which broke 16 of #1861's own tests and 1 unit test —
 *    they mock `models/Document` with `findOne`/`findByDocumentId` only, which
 *    was entirely reasonable before this. A new diagnostic on ONE handler
 *    should not oblige unrelated suites to mock a method they never call
 *    (#1821's lazy-require reasoning, one layer along). So when `find` is
 *    absent the handler answers the pre-#1863 404: the same deny, without the
 *    better label. Degrading the diagnostic is acceptable; degrading the deny
 *    would not be, and a `threw` flag carries the throwing case independently
 *    so it is never mislabelled either way.
 *
 * 2. **A missing `documentId` answered "Document not found"** for a request
 *    that named no document. Now a 400 naming the field, matching what
 *    `dataRoomController.addDocument` already answers for the identical
 *    field. The short-circuit BEFORE any query is preserved exactly: a falsy
 *    id must never reach a ZeroDB filter, because `{ id: undefined }`
 *    serialises away and matches every row (#1033) and that was a real
 *    data-loss incident (#818).
 *
 * 3. **Eight `queryTable` calls per refusal** (measured): four sequential
 *    `findOne`s, each a server-side probe plus a client-side paged scan.
 *    RECORDED, NOT SOLVED — and this change makes it NINE on the refusal path,
 *    because the reachability probe is additive. Stating that plainly rather
 *    than presenting a cost as a saving. The success path is unchanged at its
 *    previous cost, since the probe runs only when resolution found nothing.
 *
 *    Every cheaper shape I measured is a correctness regression. Reusing the
 *    probe's rows as the `{ id }` lookup silently deletes that spelling from
 *    the guard (see the measurement in the body). Collapsing all four into one
 *    unfiltered page reintroduces #1222 — a legitimate document past the first
 *    page reported absent. Dropping a spelling over-denies one of the two ids
 *    a client can really hold.
 *
 *    The real cost is a `findOne` that cannot use an index reading up to
 *    10,000 rows to answer one question, which `ZeroDBModel`'s own bounds
 *    comment calls "genuinely unfixable here" and routes to the ZeroDB-side
 *    capability question (#1736). It is paid only on the refusal path. So this
 *    is a note for whoever picks up #1736 — not a reason to trade a correct
 *    guard for a faster one.
 *
 * @returns {Promise<boolean>} true if allowed; false once a response was sent
 */
const assertDocumentInValuationCompany = async (req, res, documentId, valuation) => {
  // eslint-disable-next-line global-require
  const Document = require('../models/Document');
  // eslint-disable-next-line global-require
  const { queryDidFail } = require('../services/zerodbRowUnwrap');

  const notFound = () => {
    res.status(404).json({ success: false, error: 'Document not found' });
    return false;
  };

  // Issue #1863 item 2: say which field is missing. Still before any query.
  if (!documentId) {
    res.status(400).json({ success: false, error: 'documentId is required' });
    return false;
  }

  const lookupFailed = () => {
    res.status(503).json({
      success: false,
      error: 'Could not verify the document; please try again'
    });
    return false;
  };

  // Resolution is UNCHANGED from #1861 — same four spellings, same order,
  // same `findOne`, and a thrown lookup still swallowed to null.
  //
  // `findOne` is kept, and the spelling list is not shortened, because
  // #1861's layered order is what makes the guard accept BOTH ids a client can
  // really hold (the ZeroDB row_id every read response returns, and the stored
  // id uuid) — and because `findOne`'s fallback is `_scanPagesFor`, which pages
  // to ZERODB_MAX_SCAN_PAGES (10,000 rows, concurrently since #1752). Any
  // single-page `find` substitute reintroduces #1222: a legitimate document
  // past the first page reported absent. Over-denial is the one outcome worse
  // than the original gap (#1688's own first revision shipped exactly that).
  let threw = false;
  const tryFind = async (filter) => Promise.resolve(Document.findOne(filter))
    .catch(() => { threw = true; return null; });

  const document = await tryFind({ id: documentId })
    || await tryFind({ row_id: documentId })
    || await tryFind({ _id: documentId })
    || (typeof Document.findByDocumentId === 'function'
      ? await Promise.resolve(Document.findByDocumentId(documentId))
        .catch(() => { threw = true; return null; })
      : null);

  // A document that cannot be found REFUSES rather than letting the id
  // through: "could not disprove ownership, so allow" would turn an outage in
  // the documents table into an unvalidated write on a compliance record.
  if (!document) {
    // Issue #1863 item 1: the deny above is right, the REASON was not. Only
    // now — on the path that was about to answer "Document not found" — ask
    // whether the table was reachable at all, so an outage is not reported as
    // a verdict about the data.
    //
    // ORDER IS DELIBERATE. This runs LAST, never before resolution:
    //
    //  - It costs nothing on the success path, where most requests land.
    //  - It cannot change an allow into a deny. The resolution above already
    //    failed; this only relabels that failure.
    //  - It must NOT be hoisted and reused as the `{ id }` lookup, however
    //    tempting. Measured, on a single stored row:
    //        find({ id: 'sid_mine' }, { limit: 1 })  ->  0 rows
    //        findOne({ id: 'sid_mine' })             ->  FOUND
    //    ZeroDB cannot filter inside `row_data`, so the server-side filter
    //    matches nothing and only `findOne`'s client-side scan resolves it.
    //    Substituting `find` for `findOne` silently deletes that spelling from
    //    the guard — over-denial dressed as an optimisation, invisible to any
    //    test that only exercises the `row_id` spelling.
    //
    // `find` rather than `findOne` because `find` KEEPS #1082's marker and
    // `findOne` discards it: the marker lives on the array `find` returns,
    // while `findOne` returns a row or null. Measured, same input:
    //     queryDidFail(await Document.find({id:'x'},{limit:1}))  ->  true
    //     await Document.findOne({id:'x'})                       ->  null
    //
    // Guarded on `typeof`, matching the existing `findByDocumentId` call
    // above: this must not make `find` a hard dependency of every suite that
    // loads this controller for an unrelated handler. When it is absent the
    // answer is the pre-#1863 404 — the same deny, just without the better
    // label. Degrading the DIAGNOSTIC is acceptable; degrading the deny would
    // not be.
    if (!threw && typeof Document.find === 'function') {
      const probe = await Promise.resolve(Document.find({ id: documentId }, { limit: 1 }))
        .catch(() => null);
      if (probe === null || queryDidFail(probe)) return lookupFailed();
    }
    if (threw) return lookupFailed();
    return notFound();
  }

  const owner = resourceCompanyId(valuation);
  if (!owner || !isCompanyScopeSatisfied(document, { companyId: owner })) return notFound();

  return true;
};

/**
 * Issue #1867: refuse a `documents[].type` outside the declared enum.
 *
 * WHY THIS NEEDS A CHECK HERE AND NOT JUST THE SCHEMA FIX. #1867 made
 * `validateSchema` descend into `items`, so this constraint is now evaluated —
 * but #1189's rollout is deliberately report-only until a model declares
 * `enforceSchema: true`, and no model does. So the schema fix makes the
 * violation VISIBLE in logs; it rejects nothing. This field needs rejection,
 * because `valuationAuditService.js:238` makes it a necessary condition for an
 * IRS §409A compliance determination:
 *
 *     compliant = v.documents?.some(d => d.type === 'valuation_report');
 *
 * and `checks.overallCompliant` ANDs that with every other criterion. A `===`
 * on an unvalidated free-text string decides a federal-tax-relevant answer in
 * both directions:
 *
 *   - over-claiming: attach any document, label it `valuation_report`, and
 *     criterion 2 reports `evidence: 'Valuation report on file'`. #1861 made the
 *     cited document real and same-company, which makes the false "compliant"
 *     more credible rather than less.
 *   - under-claiming (likelier, and it hits honest customers): a caller sending
 *     `valuation-report`, `Valuation_Report` or `report` gets a genuinely
 *     uploaded valuation report recorded as NON-compliant. A hyphen is enough.
 *
 * THE ENUM IS READ FROM THE SCHEMA, NOT RETYPED. A literal list here would be a
 * second source of truth that drifts from `models/Valuation409A.js` silently —
 * the exact decay shape of the dead enum this issue is about.
 *
 * WRITE-ONLY, BY DESIGN. Stored rows are left alone. #1867 notes that whether
 * production rows already carry out-of-enum types is unmeasured and blocked on
 * #1409's credential, and a strict read-side check would refuse follow-up
 * attachments on any already-drifted valuation. Validating on write cannot
 * break an existing row, and criterion 2 already treats a drifted stored value
 * as non-compliant, so this adds no new failure mode for historical data.
 *
 * @returns {boolean} true if allowed; false once a 400 was sent
 */
const assertDocumentTypeDeclared = (res, type) => {
  const declared = Valuation409A.schema?.documents?.items?.type?.enum;
  // No declared enum (a schema refactor) means nothing to enforce. Pass rather
  // than invent a failure — a validator that rejects what it cannot read is how
  // a hardening change becomes an outage.
  if (!Array.isArray(declared) || !declared.length) return true;

  // `type` is optional on this endpoint: it is absent in legitimate requests
  // that only attach a document, and the schema's own `required: true` applies
  // to an element being written, not to this handler's contract. Only a
  // SUPPLIED value is checked, so this narrows nothing that previously worked
  // except the thing it means to narrow.
  if (type === undefined || type === null || type === '') return true;

  if (!declared.includes(type)) {
    res.status(400).json({
      success: false,
      error: `'type' must be one of [${declared.join(', ')}] (received ${JSON.stringify(type)})`,
    });
    return false;
  }
  return true;
};

const assertValuationOwnership = (req, res, valuation) => {
  if (isAdminRole(req.user?.role)) {
    return true;
  }

  const callerCompanyId = req.user?.companyId;
  if (!callerCompanyId) {
    res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    return false;
  }

  if (!isCompanyScopeSatisfied(valuation, req.user)) {
    res.status(404).json({ success: false, error: 'Valuation not found' });
    return false;
  }

  return true;
};

/**
 * Issue #897: resolve the companyId a request may act on.
 *
 * A caller-supplied companyId (path param or query) is honoured only for
 * admins. Everyone else is pinned to their JWT companyId regardless of what
 * they asked for, which is what closes the path-param IDOR on the list
 * endpoints. Returns null when there is no company scope at all.
 */
const resolveScopedCompanyId = (req, requestedCompanyId) => {
  if (isAdminRole(req.user?.role)) {
    return requestedCompanyId || req.user?.companyId || null;
  }
  return req.user?.companyId || null;
};

// Create a new valuation request
exports.createValuationRequest = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.userId;

    // Accept both the model's native fields and the frontend's simplified fields.
    // Frontend sends: { name, valuationDate, fairMarketValue, provider }
    // Model requires: companyId, requestedBy, reason (enum), status
    const body = req.body;

    // Issue #897: the body could set companyId for anyone, so a caller could
    // create a valuation inside another company — and the 'default' fallback is
    // how unscoped legacy rows get created in the first place (the backfill
    // problem referenced in getAllValuations). A body companyId is now honoured
    // only for admins; everyone else is pinned to their own company.
    const companyId = resolveScopedCompanyId(req, body.companyId);
    if (!companyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }

    const reason = body.reason || 'other';
    const fairMarketValue = body.fairMarketValue !== undefined ? Number(body.fairMarketValue) : undefined;
    const effectiveDate = body.valuationDate || body.effectiveDate;

    const valuationData = {
      companyId,
      requestedBy: userId,
      reason,
      reasonDetails: body.reasonDetails || body.name || '',
      notes: body.notes || '',
      tags: body.tags,
      metadata: body.metadata,
      createdBy: userId,
    };

    if (fairMarketValue !== undefined && !isNaN(fairMarketValue)) {
      valuationData.fairMarketValue = fairMarketValue;
    }
    if (effectiveDate) {
      valuationData.effectiveDate = effectiveDate;
    }
    if (body.provider) {
      valuationData.valuationFirm = { name: body.provider };
    }

    const valuation = await Valuation409A.create(valuationData);

    // Issue #2229: record the mutation on the activity audit trail. Only after
    // the write succeeded, and never fatal to the request.
    const valuationName = valuationData.reasonDetails || valuation.valuationId || 'valuation';
    await logActivityFromReq(req, {
      activityType: 'ValuationRequested',
      changesMade: `Requested 409A valuation ${valuationName}`,
      relatedObjects: valuation.valuationId ? [valuation.valuationId] : [],
    });

    res.status(201).json({
      success: true,
      data: valuation
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Get all valuations for a company
exports.getCompanyValuations = async (req, res) => {
  try {
    // Issue #897: pin the target company to the caller's own unless they are
    // an admin. The path/query param was used verbatim, so a founder or
    // accountant could read another company's 409A data by substituting an id.
    // A global verifyCompanyAccess middleware backstops this, but it skips the
    // comparison entirely when the caller's own companyId is null
    // (middleware/companyAuth.js: `if (requestCompanyId && userCompanyId)`),
    // and it depends on an app.js skip-list. Enforce it here too.
    const companyId = resolveScopedCompanyId(req, req.params.companyId);
    if (!companyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }
    const { status, page = 1, limit = 20 } = req.query;

    const query = { companyId };
    if (status) query.status = status;

    // ZeroDB doesn't support populate - fetch data without it
    const rawValuations = await Valuation409A.find(query, {
      sort: { createdAt: -1 },
      skip: (page - 1) * parseInt(limit),
      limit: parseInt(limit)
    });

    // Issue #897 follow-up, surfaced by the company-scoping route guard: the
    // query above is correctly scoped, but ZeroDB substring-matches string
    // fields and the read path does not post-filter, so a companyId that is a
    // prefix of another tenant's ("ainative-studio" vs "ainative-studio-team")
    // would still return that tenant's rows. Enforce exact equality. Rows with
    // no companyId belong to no tenant and are kept.
    const valuations = (rawValuations || []).filter(
      (v) => !v.companyId || v.companyId === companyId
    );

    const total = await Valuation409A.countDocuments(query);

    res.json({
      success: true,
      data: valuations,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Get a single valuation
exports.getValuation = async (req, res) => {
  try {
    const { valuationId } = req.params;

    // ZeroDB doesn't support populate - fetch data without it
    const valuation = await Valuation409A.findOne({ valuationId });

    if (!valuation) {
      return res.status(404).json({
        success: false,
        error: 'Valuation not found'
      });
    }

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, valuation)) return undefined;

    res.json({
      success: true,
      data: valuation
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Update valuation request (only in early stages)
exports.updateValuation = async (req, res) => {
  try {
    const { valuationId } = req.params;

    // Issue #1208: this was `const updates = req.body` — a raw ALIAS, not even
    // a shallow copy, so nothing stood between a client-supplied companyId and
    // the `$set`. A caller who legitimately owns a valuation (and so passes
    // #897's ownership gate immediately below) could MOVE it into their own
    // company by including one field.
    //
    // Reassignment is worse than a read leak and self-legitimising: once
    // companyId is rewritten, every subsequent assertValuationOwnership call
    // agrees the attacker owns it, so there is no later refusal for anyone to
    // notice. And the record does not merely leak — it LEAVES. The rightful
    // owner loses the 409A their option strike prices are justified by, which
    // for a 409A is an audit-trail problem as much as a confidentiality one.
    //
    // This is the #1161/#1162/#1168/#1140/#1145/#894/#1021/#1102/#1199/#1207
    // shape, and it recurs for a consistent reason: #897's ownership check sits
    // directly above the write, which makes the handler read as complete, so
    // the payload never gets a second look.
    //
    // stripTenancyFields also makes this a COPY, which fixes a second, quieter
    // problem: `delete updates.statusHistory` and the alias-mapping lines below
    // were mutating req.body itself, so any later middleware or logger saw a
    // request body the client never sent.
    const updates = stripTenancyFields(req.body, req.user);

    // Try to find by valuationId field first, then by row_id / _id
    let valuation = await Valuation409A.findOne({ valuationId });
    if (!valuation) {
      valuation = await Valuation409A.findOne({ row_id: valuationId });
    }
    if (!valuation) {
      valuation = await Valuation409A.findOne({ _id: valuationId });
    }
    if (!valuation) {
      return res.status(404).json({
        success: false,
        error: 'Valuation not found'
      });
    }

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, valuation)) return undefined;

    // Reject updates for approved valuations
    if (valuation.status === 'approved') {
      return res.status(400).json({
        success: false,
        error: 'Cannot update an approved valuation'
      });
    }

    // Use the actual stored valuationId for subsequent lookups
    const resolvedId = valuation.valuationId || valuationId;

    // Map frontend field aliases
    if (updates.name && !updates.reasonDetails) updates.reasonDetails = updates.name;
    if (updates.fairMarketValue !== undefined) updates.fairMarketValue = Number(updates.fairMarketValue);

    // Allow status updates from frontend
    const allowedStatuses = ['requested', 'in_progress', 'completed', 'approved', 'rejected'];
    if (updates.status && !allowedStatuses.includes(updates.status)) {
      delete updates.status;
    }
    delete updates.statusHistory;

    updates.updatedBy = req.user?._id || req.user?.userId;
    updates.updatedAt = new Date().toISOString();

    // Update by the filter that actually found the record
    const filterKey = valuation.valuationId ? { valuationId: resolvedId } : { row_id: valuation.row_id };
    await Valuation409A.updateOne(filterKey, { $set: updates });
    const updated = await Valuation409A.findOne(filterKey);

    // Issue #2229: record the update on the activity audit trail.
    await logActivityFromReq(req, {
      activityType: 'ValuationRequested',
      changesMade: `Updated valuation ${resolvedId}`,
      relatedObjects: [resolvedId],
    });

    res.json({
      success: true,
      data: updated
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Delete a valuation (hard delete)
exports.deleteValuation = async (req, res) => {
  try {
    const { valuationId } = req.params;

    // Issue #897: this deleted FIRST and checked nothing, so an ownership check
    // placed after the delete would be worthless — the row would already be
    // gone. Resolve and authorize before destroying anything.
    let existing = await Valuation409A.findOne({ valuationId });
    if (!existing) existing = await Valuation409A.findOne({ row_id: valuationId });
    if (!existing) existing = await Valuation409A.findOne({ _id: valuationId });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Valuation not found' });
    }
    if (!assertValuationOwnership(req, res, existing)) return undefined;

    // Delete by whichever key actually resolved the record, so the lookup and
    // the delete cannot disagree (the #829 lesson on these ZeroDB rows).
    let deleted = null;
    if (existing.valuationId) {
      deleted = await Valuation409A.findOneAndDelete({ valuationId: existing.valuationId });
    }
    if (!deleted && existing.row_id) {
      deleted = await Valuation409A.findOneAndDelete({ row_id: existing.row_id });
    }
    if (!deleted && existing._id) {
      deleted = await Valuation409A.findByIdAndDelete(existing._id);
    }
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Valuation not found' });
    }

    // Issue #2229: record the deletion on the activity audit trail.
    const deletedId = existing.valuationId || existing.row_id || existing._id || valuationId;
    await logActivityFromReq(req, {
      activityType: 'ValuationRequested',
      changesMade: `Deleted valuation ${deletedId}`,
      relatedObjects: [deletedId],
    });

    return res.json({ success: true, message: 'Valuation deleted' });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// Assign valuation firm
exports.assignValuationFirm = async (req, res) => {
  try {
    const { valuationId } = req.params;
    const { name, contactName, contactEmail, phone } = req.body;

    const valuation = await Valuation409A.findOne({ valuationId });
    if (!valuation) {
      return res.status(404).json({
        success: false,
        error: 'Valuation not found'
      });
    }

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, valuation)) return undefined;

    const updated = await Valuation409A.assignValuationFirm(
      valuationId,
      { name, contactName, contactEmail, phone },
      req.user._id
    );

    res.json({
      success: true,
      data: updated
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Receive draft report
exports.receiveDraft = async (req, res) => {
  try {
    const { valuationId } = req.params;
    const { fairMarketValue, valuationMethod, effectiveDate, notes } = req.body;

    const valuation = await Valuation409A.findOne({ valuationId });
    if (!valuation) {
      return res.status(404).json({
        success: false,
        error: 'Valuation not found'
      });
    }

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, valuation)) return undefined;

    const updated = await Valuation409A.receiveDraft(
      valuationId,
      { fairMarketValue, valuationMethod, effectiveDate, notes },
      req.user._id
    );

    res.json({
      success: true,
      data: updated
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Start review
exports.startReview = async (req, res) => {
  try {
    const { valuationId } = req.params;
    const { notes } = req.body;

    const valuation = await Valuation409A.findOne({ valuationId });
    if (!valuation) {
      return res.status(404).json({
        success: false,
        error: 'Valuation not found'
      });
    }

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, valuation)) return undefined;

    const updated = await Valuation409A.startReview(valuationId, req.user._id, notes);

    res.json({
      success: true,
      data: updated
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Approve valuation
exports.approveValuation = async (req, res) => {
  try {
    const { valuationId } = req.params;
    const { resolution, notes } = req.body;

    const valuation = await Valuation409A.findOne({ valuationId });
    if (!valuation) {
      return res.status(404).json({
        success: false,
        error: 'Valuation not found'
      });
    }

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, valuation)) return undefined;

    const updated = await Valuation409A.approve(valuationId, req.user._id, resolution ? { resolution } : null);

    if (notes) {
      await Valuation409A.updateOne({ valuationId }, { $set: { notes } });
    }

    const result = notes ? await Valuation409A.findOne({ valuationId }) : updated;

    res.json({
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

// Cancel valuation request
exports.cancelValuation = async (req, res) => {
  try {
    const { valuationId } = req.params;
    const { reason } = req.body;

    const valuation = await Valuation409A.findOne({ valuationId });
    if (!valuation) {
      return res.status(404).json({
        success: false,
        error: 'Valuation not found'
      });
    }

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, valuation)) return undefined;

    if (!Valuation409A.canTransitionTo(valuation.status, 'cancelled')) {
      return res.status(400).json({
        success: false,
        error: `Cannot cancel valuation in ${valuation.status} status`
      });
    }

    const updated = await Valuation409A.transitionTo(valuationId, 'cancelled', req.user._id, reason || 'Cancelled by user');

    res.json({
      success: true,
      data: updated
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Add document to valuation
exports.addDocument = async (req, res) => {
  try {
    const { valuationId } = req.params;
    const { documentId, type, name } = req.body;

    const valuation = await Valuation409A.findOne({ valuationId });
    if (!valuation) {
      return res.status(404).json({
        success: false,
        error: 'Valuation not found'
      });
    }

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, valuation)) return undefined;

    // Issue #1852: the check above proves the VALUATION is the caller's. It
    // says nothing about `documentId`, which arrives in the same body and is
    // pushed verbatim onto the valuation's `documents` array — the array
    // valuationAuditService builds the 409A compliance timeline from. Resolved
    // and compared against the valuation's own company before it is stored.
    if (!(await assertDocumentInValuationCompany(req, res, documentId, valuation))) {
      return undefined;
    }

    // Issue #1867: `type` is the field valuationAuditService turns into an IRS
    // §409A compliance determination, and its declared enum was unenforced at
    // every layer. Checked against the schema's own list before it is stored.
    if (!assertDocumentTypeDeclared(res, type)) return undefined;

    const updated = await Valuation409A.addDocument(valuationId, { documentId, type, name }, req.user._id);

    // Issue #2229: record the document attachment on the activity audit trail.
    await logActivityFromReq(req, {
      activityType: 'DocumentUpload',
      changesMade: `Added document ${name || documentId} to valuation ${valuationId}`,
      relatedObjects: [valuationId, documentId].filter(Boolean),
    });

    res.json({
      success: true,
      data: updated
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      error: error.message
    });
  }
};

// Get current valuation for a company
exports.getCurrentValuation = async (req, res) => {
  try {
    // Issue #897: pin the target company to the caller's own unless they are
    // an admin. The path/query param was used verbatim, so a founder or
    // accountant could read another company's 409A data by substituting an id.
    // A global verifyCompanyAccess middleware backstops this, but it skips the
    // comparison entirely when the caller's own companyId is null
    // (middleware/companyAuth.js: `if (requestCompanyId && userCompanyId)`),
    // and it depends on an app.js skip-list. Enforce it here too.
    const companyId = resolveScopedCompanyId(req, req.params.companyId);
    if (!companyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }

    const valuation = await Valuation409A.findCurrentValuation(companyId);

    if (!valuation) {
      return res.status(404).json({
        success: false,
        error: 'No current valuation found',
        data: null
      });
    }

    res.json({
      success: true,
      data: valuation
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Get expiring valuations (for reminders)
exports.getExpiringValuations = async (req, res) => {
  try {
    const { days = 60 } = req.query;

    // Issue #897: findExpiringValuations scans every company. The route admits
    // founder and accountant, so this disclosed other tenants' valuation
    // records and their expiry dates. Scope to the caller's own company.
    const scopedCompanyId = resolveTargetCompanyId(req);
    if (!scopedCompanyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }

    const all = await Valuation409A.findExpiringValuations(parseInt(days));
    const valuations = (all || []).filter((v) => v.companyId === scopedCompanyId);

    res.json({
      success: true,
      data: valuations,
      count: valuations.length
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Get valuation history for a company
exports.getValuationHistory = async (req, res) => {
  try {
    // Issue #897: pin the target company to the caller's own unless they are
    // an admin. The path/query param was used verbatim, so a founder or
    // accountant could read another company's 409A data by substituting an id.
    // A global verifyCompanyAccess middleware backstops this, but it skips the
    // comparison entirely when the caller's own companyId is null
    // (middleware/companyAuth.js: `if (requestCompanyId && userCompanyId)`),
    // and it depends on an app.js skip-list. Enforce it here too.
    const companyId = resolveScopedCompanyId(req, req.params.companyId);
    if (!companyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }

    const history = await Valuation409A.getCompanyValuationHistory(companyId);

    res.json({
      success: true,
      data: history
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Get company valuation summary
exports.getCompanySummary = async (req, res) => {
  try {
    // Issue #897: pin the target company to the caller's own unless they are
    // an admin. The path/query param was used verbatim, so a founder or
    // accountant could read another company's 409A data by substituting an id.
    // A global verifyCompanyAccess middleware backstops this, but it skips the
    // comparison entirely when the caller's own companyId is null
    // (middleware/companyAuth.js: `if (requestCompanyId && userCompanyId)`),
    // and it depends on an app.js skip-list. Enforce it here too.
    const companyId = resolveScopedCompanyId(req, req.params.companyId);
    if (!companyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }

    const [valuations, currentValuation] = await Promise.all([
      Valuation409A.find({ companyId }),
      Valuation409A.findCurrentValuation(companyId)
    ]);

    const summary = {
      total: valuations.length,
      byStatus: {},
      currentValuation: currentValuation ? {
        valuationId: currentValuation.valuationId,
        fairMarketValue: currentValuation.fairMarketValue,
        effectiveDate: currentValuation.effectiveDate,
        expirationDate: currentValuation.expirationDate,
        // Issue #1930 item 4b: both of these were field reads of STATIC
        // METHODS, so both were `undefined` on every response — and
        // `undefined` serialises away in JSON, so the keys vanished entirely
        // rather than carrying a visibly wrong value.
        //
        //   getDaysUntilExpiration  Valuation409A.js:397  arity 1  not in schema
        //   needsRenewalReminder    Valuation409A.js:409  arity 1  not in schema
        //
        // `daysUntilExpiration` was also the wrong NAME, not just the wrong
        // shape: the model never exposes that spelling. The only
        // `daysUntilExpiration:` write in the repo is on the unrelated
        // ExerciseRequest model (:64), set to null.
        //
        // Unlike the rest of #1930 this endpoint does not crash, so this half
        // was live the whole time: the UI could never warn that a 409A was
        // about to expire, with nothing on screen to prompt anyone to check.
        //
        // getDaysUntilExpiration returns null when there is no expirationDate.
        // That stays null — a 0 would read as "expires today", a false alarm.
        daysUntilExpiration: Valuation409A.getDaysUntilExpiration(currentValuation),
        needsRenewalReminder: Valuation409A.needsRenewalReminder(currentValuation)
      } : null,
      hasCurrentValuation: !!currentValuation,
      needsNewValuation: !currentValuation
    };

    for (const valuation of valuations) {
      summary.byStatus[valuation.status] = (summary.byStatus[valuation.status] || 0) + 1;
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

// Process expired valuations (cron job endpoint)
exports.processExpiredValuations = async (req, res) => {
  try {
    const expiredValuations = await Valuation409A.findExpiredValuations();

    res.json({
      success: true,
      message: `Processed ${expiredValuations.length} expired valuations`,
      data: expiredValuations.map(v => ({
        valuationId: v.valuationId,
        companyId: v.companyId,
        expirationDate: v.expirationDate
      }))
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// ============================================================================
// AI-POWERED 409A WORKFLOW ENDPOINTS
// ============================================================================

// Submit financial inputs + business context, transition to data_collection
exports.submitInputs = async (req, res) => {
  try {
    const { valuationId } = req.params;
    const { financialInputs, businessContext } = req.body;

    if (!financialInputs || !businessContext) {
      return res.status(400).json({ success: false, error: 'financialInputs and businessContext are required' });
    }

    let valuation = await Valuation409A.findOne({ valuationId });
    if (!valuation) valuation = await Valuation409A.findOne({ row_id: valuationId });
    if (!valuation) return res.status(404).json({ success: false, error: 'Valuation not found' });

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, valuation)) return undefined;

    const fk = valuation.valuationId ? { valuationId: valuation.valuationId } : { row_id: valuation.row_id };
    const now = new Date().toISOString();

    await Valuation409A.updateOne(fk, {
      $set: {
        financialInputs,
        businessContext,
        status: 'data_collection',
        aiStatus: 'not_started',
        updatedAt: now
      }
    });

    const updated = await Valuation409A.findOne(fk);
    res.json({ success: true, data: updated });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// Create Stripe checkout session for 409A payment ($999 flat fee)
exports.createPaymentSession = async (req, res) => {
  try {
    const { valuationId } = req.params;
    const { successUrl, cancelUrl } = req.body;

    let valuation = await Valuation409A.findOne({ valuationId });
    if (!valuation) valuation = await Valuation409A.findOne({ row_id: valuationId });
    if (!valuation) return res.status(404).json({ success: false, error: 'Valuation not found' });

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, valuation)) return undefined;

    if (!['data_collection', 'requested'].includes(valuation.status)) {
      return res.status(400).json({ success: false, error: 'Valuation is not in a payable state' });
    }
    if (valuation.paymentStatus === 'paid') {
      return res.status(400).json({ success: false, error: 'This valuation has already been paid for' });
    }

    const stripeService = require('../services/stripeService');
    if (!stripeService.isConfigured()) {
      return res.status(503).json({ success: false, error: 'Payment processing not configured' });
    }

    const stripe = stripeService.getStripe();
    const resolvedId = valuation.valuationId || valuation.row_id;
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card', 'link'],
      line_items: [{
        price_data: {
          currency: PLATFORM_CURRENCY,
          product_data: {
            name: '409A Valuation Report',
            description: 'AI-powered 409A fair market value analysis with accountant review and sign-off'
          },
          // Issue #1223: was a second literal 99900, duplicating
          // accountantController's. Both now read config/pricing.js so the
          // checkout price and the PaymentIntent price cannot drift apart — a
          // caller charged one figure while the invoice says another is worse
          // than either number being wrong.
          unit_amount: VALUATION_409A_REVIEW_CENTS
        },
        quantity: 1
      }],
      mode: 'payment',
      success_url: successUrl || `${process.env.FRONTEND_URL}/valuations/${resolvedId}?payment=success`,
      cancel_url: cancelUrl || `${process.env.FRONTEND_URL}/valuations/${resolvedId}?payment=cancelled`,
      metadata: { valuationId: resolvedId, companyId: valuation.companyId }
    });

    // Store the session ID on the valuation for webhook reconciliation
    const fk = valuation.valuationId ? { valuationId: valuation.valuationId } : { row_id: valuation.row_id };
    await Valuation409A.updateOne(fk, {
      $set: { stripeSessionId: session.id, updatedAt: new Date().toISOString() }
    });

    res.json({ success: true, sessionId: session.id, url: session.url });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// Mark valuation as paid (called by Stripe webhook or manually by admin)
exports.markPaid = async (req, res) => {
  try {
    const { valuationId } = req.params;
    const { stripeSessionId } = req.body;

    let valuation = await Valuation409A.findOne({ valuationId });
    if (!valuation) valuation = await Valuation409A.findOne({ row_id: valuationId });
    if (!valuation) return res.status(404).json({ success: false, error: 'Valuation not found' });

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, valuation)) return undefined;

    const fk = valuation.valuationId ? { valuationId: valuation.valuationId } : { row_id: valuation.row_id };
    await Valuation409A.updateOne(fk, {
      $set: {
        paymentStatus: 'paid',
        paidAt: new Date().toISOString(),
        stripeSessionId: stripeSessionId || valuation.stripeSessionId,
        updatedAt: new Date().toISOString()
      }
    });

    res.json({ success: true, message: 'Payment recorded' });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// Trigger AI valuation run (requires payment)
exports.runAI = async (req, res) => {
  try {
    const { valuationId } = req.params;

    let valuation = await Valuation409A.findOne({ valuationId });
    if (!valuation) valuation = await Valuation409A.findOne({ row_id: valuationId });
    if (!valuation) return res.status(404).json({ success: false, error: 'Valuation not found' });

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, valuation)) return undefined;

    if (valuation.paymentStatus !== 'paid' && req.user?.role !== 'admin') {
      return res.status(402).json({ success: false, error: 'Payment required before running AI valuation' });
    }
    if (!valuation.financialInputs || !valuation.businessContext?.industry) {
      return res.status(400).json({ success: false, error: 'Financial inputs and business context must be submitted first' });
    }
    if (['ai_processing', 'accountant_review', 'accountant_approved', 'released'].includes(valuation.aiStatus)) {
      return res.status(400).json({ success: false, error: `AI is already in ${valuation.aiStatus} state` });
    }

    const fk = valuation.valuationId ? { valuationId: valuation.valuationId } : { row_id: valuation.row_id };
    await Valuation409A.updateOne(fk, {
      $set: { aiStatus: 'researching', status: 'ai_processing', updatedAt: new Date().toISOString() }
    });

    // Run agent asynchronously — don't await
    const resolvedId = valuation.valuationId || valuation.row_id;
    const { runValuationAgent } = require('../services/valuation409AAgentService');
    runValuationAgent(resolvedId).catch(err => {
      console.error(`[409A] Background agent failed for ${resolvedId}:`, err.message);
    });

    res.json({ success: true, message: 'AI valuation started. Poll /ai-status for progress.' });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// Poll AI status
exports.getAIStatus = async (req, res) => {
  try {
    const { valuationId } = req.params;

    let valuation = await Valuation409A.findOne({ valuationId });
    if (!valuation) valuation = await Valuation409A.findOne({ row_id: valuationId });
    if (!valuation) return res.status(404).json({ success: false, error: 'Valuation not found' });

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, valuation)) return undefined;

    res.json({
      success: true,
      data: {
        aiStatus: valuation.aiStatus || 'not_started',
        status: valuation.status,
        aiStartedAt: valuation.aiStartedAt,
        aiCompletedAt: valuation.aiCompletedAt,
        aiErrorMessage: valuation.aiErrorMessage || null,
        fairMarketValue: valuation.fairMarketValue || null
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// Download PDF report
exports.downloadPDF = async (req, res) => {
  try {
    const { valuationId } = req.params;

    let val = await Valuation409A.findOne({ valuationId });
    if (!val) val = await Valuation409A.findOne({ row_id: valuationId });
    if (!val) return res.status(404).json({ success: false, error: 'Valuation not found' });

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, val)) return undefined;

    if (!val.aiReport) {
      return res.status(404).json({ success: false, error: 'Report not yet generated' });
    }

    // Only released reports are publicly downloadable; accountant+ can download anytime
    const allowedRoles = ['admin', 'accountant'];
    if (val.status !== 'released' && !allowedRoles.includes(req.user?.role)) {
      return res.status(403).json({ success: false, error: 'Report not yet released' });
    }

    const ShareClass = require('../models/ShareClass');
    const EquityGrant = require('../models/EquityGrant');

    // Issue #1026: a 409A is a tax-compliance document relied on for option
    // strike prices, so "I could not read the cap table" must never be
    // rendered as "this company has no capital structure".
    //
    // This block previously had TWO independent layers that collapsed those
    // two cases into one, both silent:
    //
    //   shareClasses = await ShareClass.find(...) || [];   // miss -> empty
    //   } catch (capErr) { /* cap table data is best-effort */ }  // throw -> gone
    //
    // The second swallowed the error with no log line at all, so a missing
    // table, a transport failure or an expired token produced a
    // capital-structure-less 409A served as a successful 200, with no trace of
    // why. That silence is also why #1026's underlying table split
    // (`models/ShareClass` reads `securities`; the mounted write API writes
    // `share_classes`) accumulated unnoticed: the failure mode it causes
    // produces no signal.
    //
    // NOT changed to fail closed. A released valuation a founder cannot
    // download is its own incident — the #1007 lesson — and a genuine zero is
    // legitimate for a company with nothing recorded yet. So the three cases
    // are distinguished and two of them are made loud:
    //
    //   read ok, zero rows  -> quiet, unchanged (a real empty cap table)
    //   read ok, rows       -> unchanged
    //   read FAILED         -> logged, and flagged to the PDF so the document
    //                          says the data could not be retrieved rather
    //                          than implying none exists
    let shareClasses = [];
    let totalGrantedOptions = 0;
    let capTableUnavailable = false;
    const capTableErrors = [];

    const readFailed = (result) => {
      // #1082: queryTable resolves with a MARKED empty array for a missing
      // table rather than throwing, so neither the catch below nor a `|| []`
      // would ever fire for it. Without this explicit check, a missing
      // `securities` table reads as "no share classes" — the single most
      // likely production shape of #1026's split.
      return Boolean(result && result.queryFailed);
    };

    try {
      const found = await ShareClass.find({ companyId: val.companyId });
      if (readFailed(found)) {
        capTableUnavailable = true;
        capTableErrors.push(`share classes: ${found.error || 'QUERY_FAILED'}`);
      } else {
        shareClasses = found || [];
      }
    } catch (capErr) {
      capTableUnavailable = true;
      capTableErrors.push(`share classes: ${capErr.message}`);
    }

    try {
      const grants = await EquityGrant.find({ companyId: val.companyId });
      if (readFailed(grants)) {
        // The grants total feeds the fully-diluted figure. A silent zero here
        // understates dilution, which is the number a strike price rests on —
        // so this is flagged just as loudly as a missing share class.
        capTableUnavailable = true;
        capTableErrors.push(`equity grants: ${grants.error || 'QUERY_FAILED'}`);
      } else {
        totalGrantedOptions = (grants || []).reduce(
          (sum, g) => sum + (Number(g.numberOfShares) || 0), 0
        );
      }
    } catch (capErr) {
      capTableUnavailable = true;
      capTableErrors.push(`equity grants: ${capErr.message}`);
    }

    if (capTableUnavailable) {
      console.error(
        `[409A #1026] Capital structure for valuation ${val.valuationId || val.row_id} ` +
        `(company ${val.companyId}) could not be read — the PDF will state the data was ` +
        `unavailable rather than imply none exists. Causes: ${capTableErrors.join('; ')}. ` +
        `If this is a missing table, check #1026: models/ShareClass reads 'securities' ` +
        `while the mounted write API writes 'share_classes'.`
      );
    }

    const capTableData = { shareClasses, totalGrantedOptions, capTableUnavailable };

    const { generatePDF } = require('../services/valuation409APdfService');
    const tmpPath = await generatePDF(val.valuationId || val.row_id, capTableData);

    const fs = require('fs');
    const filename = `409A-${val.companyId || 'report'}-${(val.valuationId || val.row_id).slice(0, 8)}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    const stream = fs.createReadStream(tmpPath);
    stream.pipe(res);
    stream.on('end', () => { try { fs.unlinkSync(tmpPath); } catch {} });
    stream.on('error', (err) => res.status(500).json({ success: false, error: err.message }));
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// Get full AI report content
exports.getAIReport = async (req, res) => {
  try {
    const { valuationId } = req.params;

    let valuation = await Valuation409A.findOne({ valuationId });
    if (!valuation) valuation = await Valuation409A.findOne({ row_id: valuationId });
    if (!valuation) return res.status(404).json({ success: false, error: 'Valuation not found' });

    // Issue #897: confirm the record belongs to the caller's company before
    // reading or mutating it. The route gate only establishes a role.
    if (!assertValuationOwnership(req, res, valuation)) return undefined;

    if (!valuation.aiReport) {
      return res.status(404).json({ success: false, error: 'AI report not yet generated' });
    }

    res.json({
      success: true,
      data: {
        report: valuation.aiReport,
        comparables: valuation.aiSelectedComparables || [],
        reconciliation: valuation.aiReconciliation || null,
        fairMarketValue: valuation.fairMarketValue,
        accountantSignedAt: valuation.accountantSignedAt || null,
        accountantSignatureRecord: valuation.accountantSignatureRecord || null,
        status: valuation.status,
        releasedToCompanyAt: valuation.releasedToCompanyAt || null
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// ============================================================================
// AUDIT TRAIL ENDPOINTS (Issue #63)
// ============================================================================

const ValuationAuditService = require('../services/valuationAuditService');

// Get audit trail for a specific valuation
exports.getValuationAuditTrail = async (req, res) => {
  try {
    const { valuationId } = req.params;

    // Issue #897: this handler never fetched the record locally, so there was
    // nothing to compare a company against — it passed the id straight to the
    // service. Resolve the valuation first and check ownership, otherwise the
    // audit trail (status transitions, who changed what, FMV history) was
    // readable for any company's valuation by id.
    let auditValuation = await Valuation409A.findOne({ valuationId });
    if (!auditValuation) auditValuation = await Valuation409A.findOne({ row_id: valuationId });
    if (!auditValuation) {
      return res.status(404).json({ success: false, error: 'Valuation not found' });
    }
    if (!assertValuationOwnership(req, res, auditValuation)) return undefined;

    const auditTrail = await ValuationAuditService.getValuationAuditTrail(valuationId);

    res.json({
      success: true,
      data: auditTrail
    });
  } catch (error) {
    res.status(error.message === 'Valuation not found' ? 404 : 500).json({
      success: false,
      error: error.message
    });
  }
};

// Generate IRS compliance report
exports.generateIRSComplianceReport = async (req, res) => {
  try {
    // Issue #897: pin the target company to the caller's own unless they are
    // an admin. The path/query param was used verbatim, so a founder or
    // accountant could read another company's 409A data by substituting an id.
    // A global verifyCompanyAccess middleware backstops this, but it skips the
    // comparison entirely when the caller's own companyId is null
    // (middleware/companyAuth.js: `if (requestCompanyId && userCompanyId)`),
    // and it depends on an app.js skip-list. Enforce it here too.
    const companyId = resolveScopedCompanyId(req, req.params.companyId);
    if (!companyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }
    const { fiscalYear } = req.query;

    const report = await ValuationAuditService.generateIRSComplianceReport(
      companyId,
      fiscalYear ? parseInt(fiscalYear) : null
    );

    res.json({
      success: true,
      data: report
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Generate GAAP compliance report (ASC 718)
exports.generateGAAPComplianceReport = async (req, res) => {
  try {
    // Issue #897: pin the target company to the caller's own unless they are
    // an admin. The path/query param was used verbatim, so a founder or
    // accountant could read another company's 409A data by substituting an id.
    // A global verifyCompanyAccess middleware backstops this, but it skips the
    // comparison entirely when the caller's own companyId is null
    // (middleware/companyAuth.js: `if (requestCompanyId && userCompanyId)`),
    // and it depends on an app.js skip-list. Enforce it here too.
    const companyId = resolveScopedCompanyId(req, req.params.companyId);
    if (!companyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }
    const { fiscalYear } = req.query;

    const report = await ValuationAuditService.generateGAAPComplianceReport(
      companyId,
      fiscalYear ? parseInt(fiscalYear) : null
    );

    res.json({
      success: true,
      data: report
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Generate comprehensive audit report
exports.generateAuditReport = async (req, res) => {
  try {
    // Issue #897: pin the target company to the caller's own unless they are
    // an admin. The path/query param was used verbatim, so a founder or
    // accountant could read another company's 409A data by substituting an id.
    // A global verifyCompanyAccess middleware backstops this, but it skips the
    // comparison entirely when the caller's own companyId is null
    // (middleware/companyAuth.js: `if (requestCompanyId && userCompanyId)`),
    // and it depends on an app.js skip-list. Enforce it here too.
    const companyId = resolveScopedCompanyId(req, req.params.companyId);
    if (!companyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }
    const { fiscalYear, startDate, endDate } = req.query;

    const report = await ValuationAuditService.generateAuditReport(companyId, {
      fiscalYear: fiscalYear ? parseInt(fiscalYear) : null,
      startDate,
      endDate
    });

    res.json({
      success: true,
      data: report
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Export audit data for external systems
exports.exportAuditData = async (req, res) => {
  try {
    // Issue #897: pin the target company to the caller's own unless they are
    // an admin. The path/query param was used verbatim, so a founder or
    // accountant could read another company's 409A data by substituting an id.
    // A global verifyCompanyAccess middleware backstops this, but it skips the
    // comparison entirely when the caller's own companyId is null
    // (middleware/companyAuth.js: `if (requestCompanyId && userCompanyId)`),
    // and it depends on an app.js skip-list. Enforce it here too.
    const companyId = resolveScopedCompanyId(req, req.params.companyId);
    if (!companyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }
    const { format = 'json' } = req.query;

    const data = await ValuationAuditService.exportAuditData(companyId, format);

    res.json({
      success: true,
      data
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Get all valuations (for list view)
exports.getAllValuations = async (req, res) => {
  try {
    const { page = 1, limit = 20, status } = req.query;
    const query = {};
    // Scope to the caller's company. This previously only filtered when the
    // CALLER supplied companyId, deliberately, because legacy rows were stored
    // without one — but that exposed every tenant's 409A valuations (including
    // confidential business descriptions, risks and competitive advantages) to
    // anyone who simply omitted the parameter (#846). Legacy rows missing a
    // companyId are a backfill problem; they do not justify an unscoped read.
    // A cross-company override stays available to admin tiers only.
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.json({
        success: true,
        data: [],
        pagination: { page: parseInt(page), limit: parseInt(limit), total: 0, pages: 0 }
      });
    }
    query.companyId = companyId;
    if (status) query.status = status;

    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);

    let valuations = [];
    try {
      valuations = await Valuation409A.find(query, {
        sort: { createdAt: -1 },
        skip: (pageNum - 1) * limitNum,
        limit: limitNum
      });
    } catch (dbErr) {
      // Table may not exist yet — return empty gracefully
      console.warn('getAllValuations: DB error (table may not exist):', dbErr.message);
    }

    res.json({
      success: true,
      data: valuations || [],
      pagination: {
        page: pageNum,
        limit: limitNum,
        total: (valuations || []).length,
        pages: Math.ceil((valuations || []).length / limitNum) || 0
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Get valuation analytics
exports.getValuationAnalytics = async (req, res) => {
  try {
    // Issue #897: this read was entirely unscoped — find({}) returned every
    // tenant's valuations, and recentActivity below echoes valuationId, status
    // and fairMarketValue, so a founder or accountant saw other companies' FMV.
    // Same class as #846, which was fixed in getAllValuations; this sibling was
    // missed. Scoped the same way, via resolveTargetCompanyId.
    const analyticsCompanyId = resolveTargetCompanyId(req);
    if (!analyticsCompanyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }

    let valuations = [];
    try {
      valuations = await Valuation409A.find(
        { companyId: analyticsCompanyId },
        { sort: { createdAt: -1 } }
      );
      // ZeroDB substring-matches string fields and does not post-filter reads,
      // so a companyId that prefixes another tenant's would match theirs too.
      valuations = (valuations || []).filter(
        (v) => !v.companyId || v.companyId === analyticsCompanyId
      );
    } catch (dbErr) {
      console.warn('getValuationAnalytics: DB error:', dbErr.message);
    }

    const byStatus = {};
    for (const v of valuations) {
      byStatus[v.status] = (byStatus[v.status] || 0) + 1;
    }

    const totalValuations = valuations.length;
    const pendingValuations = (byStatus.requested || 0) + (byStatus.in_progress || 0);
    const completedValuations = (byStatus.completed || 0) + (byStatus.approved || 0);

    const valuationsByStatus = Object.entries(byStatus).map(([status, count]) => ({ status, count }));

    // Group by month (last 12 months)
    const monthCounts = {};
    for (const v of valuations) {
      if (v.createdAt) {
        const d = new Date(v.createdAt);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        monthCounts[key] = (monthCounts[key] || 0) + 1;
      }
    }
    const valuationsByMonth = Object.entries(monthCounts)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, count]) => ({ month, count }));

    res.json({
      success: true,
      data: {
        totalValuations,
        pendingValuations,
        completedValuations,
        averageProcessingTime: 0,
        valuationsByStatus,
        valuationsByMonth,
        recentActivity: valuations.slice(0, 5).map(v => ({
          valuationId: v.valuationId || v.row_id,
          status: v.status,
          fairMarketValue: v.fairMarketValue,
          createdAt: v.createdAt
        }))
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};

// Get latest valuation for a company
exports.getLatestValuation = async (req, res) => {
  try {
    // Issue #897: same pinning as the path-param handlers — a non-admin always
    // reads their own company regardless of the companyId they asked for.
    const companyId = resolveScopedCompanyId(req, req.query.companyId);

    if (!companyId) {
      return res.status(400).json({
        success: false,
        error: 'companyId query parameter is required'
      });
    }

    // Try approved/current first
    let valuation = null;
    if (companyId && companyId !== 'default') {
      valuation = await Valuation409A.findCurrentValuation(companyId);
    }

    // Fall back: return the most recent valuation regardless of status
    if (!valuation) {
      const query = companyId && companyId !== 'default' ? { companyId } : {};
      const all = await Valuation409A.find(query, { sort: { createdAt: -1 }, limit: 1 });
      valuation = all[0] || null;
    }

    res.json({
      success: true,
      valuation: valuation || null
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
};
