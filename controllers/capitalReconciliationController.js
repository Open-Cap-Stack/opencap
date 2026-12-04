'use strict';

/**
 * Capital Reconciliation Actions API.
 * Issue #766 (epic #759). PRD §6, §8.
 *
 * The human decision layer over #764's matching engine. #764 deliberately
 * never touches a capital record at any confidence tier — this is the only
 * place a person's decision is recorded, which makes it the exact point at
 * which that guarantee could be lost.
 *
 * THE RULE, carried forward from #764 and #766's own acceptance criteria:
 *
 *   "Create Capital Record ... require explicit user confirmation before
 *    creating it (never auto-create)"
 *
 * So CONFIRMING a match LINKS a transaction to an existing record. It never
 * mints one. No handler in this file creates a SAFE, convertible note or
 * equity record, and tests assert that for all four verbs — because a
 * reconciliation flow that quietly creates capital records would let a
 * mis-synced bank deposit invent a financing round.
 *
 * "Create Capital Record" itself is deliberately NOT implemented here: it
 * needs a prepopulated draft reviewed and submitted through the existing
 * SAFE/note creation endpoints (which carry their own validation, RBAC and
 * audit), not a second creation path bolted onto reconciliation. Recorded on
 * the issue rather than guessed at.
 */

const CapitalReconciliation = require('../models/CapitalReconciliation');
const AccountingTransaction = require('../models/AccountingTransaction');
const SAFE = require('../models/SAFE');
const ConvertibleNote = require('../models/ConvertibleNote');
const { resolveTargetCompanyId } = require('../middleware/companyScope');

const { VALID_CAPITAL_RECORD_TYPES } = CapitalReconciliation;

/**
 * Issue #765: parse an amount that may have arrived as a string.
 *
 * `row_data` is JSON text and numerics reach us as strings through several
 * paths — the same reason zerodbService's exact-match post-filter compares with
 * String() on both sides. Summing those naively concatenates
 * ('100000' + '50000' === '10000050000').
 *
 * An unparseable value contributes 0 rather than NaN. One bad row must not turn
 * every figure on the page into "$NaN", which is indistinguishable from a
 * backend outage and strictly less useful than a slightly-low total next to a
 * visible row count.
 */
const toAmount = (value) => {
  if (value === null || value === undefined || value === '') return 0;
  const n = typeof value === 'number' ? value : Number(String(value).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : 0;
};

/**
 * Which model backs each capital record type, for verifying a manual link.
 *
 * Only the types #764's engine can currently produce are linkable. The other
 * five in VALID_CAPITAL_RECORD_TYPES need a field-semantics decision (an SPV
 * contribution is `committedAmount` vs `wiredAmount` — different events with
 * different dates), and guessing a mapping here would let a caller link a
 * transaction to a record whose amount means something else.
 */
const LINKABLE_RECORD_MODELS = {
  safe: { model: SAFE, idField: 'safeId' },
  convertible_note: { model: ConvertibleNote, idField: 'noteId' },
};

/**
 * Resolve the caller's company, or send the refusal.
 *
 * #970: a scope that cannot be established is denied, never treated as a
 * wildcard. These handlers write audit entries against cap-table money, so an
 * unscoped caller must not reach a row at all.
 */
function requireCompany(req, res) {
  const companyId = resolveTargetCompanyId(req);
  if (!companyId) {
    res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    return null;
  }
  return companyId;
}

/**
 * Load a reconciliation row the caller may act on, or send the refusal.
 *
 * Answers 404 for both absent and foreign rows — identical responses, so
 * reconciliationIds cannot be enumerated across tenants.
 *
 * The company term goes in the lookup AND is re-compared exactly: ZeroDB
 * substring-matches string fields on reads (#979), so 'ainative-studio' also
 * matches 'ainative-studio-team', and acting on a sibling tenant's row would
 * be a cross-tenant write with this caller's userId stamped on it.
 */
async function loadOwnedRow(req, res, companyId) {
  const { id } = req.params;
  if (!id) {
    res.status(400).json({ success: false, error: 'reconciliationId is required' });
    return null;
  }

  const found = await CapitalReconciliation.findOne({ reconciliationId: id, companyId });
  if (!found || String(found.companyId ?? '') !== String(companyId)) {
    res.status(404).json({ success: false, error: 'Reconciliation not found' });
    return null;
  }
  return found;
}

/**
 * Verify a caller-supplied capital record: it must exist AND belong to this
 * company. Returns `{ ok: true }` on success, or sends the refusal and returns
 * `{ ok: false }`.
 *
 * Extracted for #1897 so `linkMatch` and `createReconciliation` cannot drift.
 * Both accept the same caller-supplied `capitalRecordType`/`capitalRecordId`
 * pair and both write an audited RECONCILED association from it, so a
 * correction to one check must reach the other — four hand-copied validations
 * is the drift #984 documents.
 *
 * `capitalRecordId` is caller-supplied, so without this a founder could attach
 * their transaction to a rival's SAFE and the result would be a confirmed,
 * audited association pointing across a tenant boundary into someone else's
 * cap table.
 */
async function verifyCapitalRecord(res, companyId, capitalRecordType, capitalRecordId) {
  if (!VALID_CAPITAL_RECORD_TYPES.includes(capitalRecordType)) {
    res.status(400).json({
      success: false,
      error: `Invalid capitalRecordType. Must be one of: ${VALID_CAPITAL_RECORD_TYPES.join(', ')}`
    });
    return { ok: false };
  }

  const binding = LINKABLE_RECORD_MODELS[capitalRecordType];
  if (!binding) {
    // A declared type with no verified mapping yet. Refusing is the honest
    // answer: linking without being able to confirm the record exists and is
    // ours would be exactly the cross-tenant write this check prevents.
    res.status(400).json({
      success: false,
      error: `Linking ${capitalRecordType} records is not supported yet — only ${Object.keys(LINKABLE_RECORD_MODELS).join(', ')} can be verified today.`
    });
    return { ok: false };
  }

  const record = await binding.model.findOne({ [binding.idField]: capitalRecordId });
  // Exact comparison, same #979 reason as loadOwnedRow: ZeroDB
  // substring-matches string fields, so 'ainative-studio' also matches
  // 'ainative-studio-team'. A foreign record answers exactly as an absent one,
  // so ids cannot be probed across tenants.
  if (!record || String(record.companyId ?? '') !== String(companyId)) {
    res.status(404).json({ success: false, error: 'Capital record not found' });
    return { ok: false };
  }

  return { ok: true };
}

/** Trim a caller-supplied note to something storable. */
const sanitizeNote = (value) =>
  (typeof value === 'string' && value.trim() ? value.trim().slice(0, 2000) : undefined);

/** The acting user's id, taken from the token and never from the body. */
const actorId = (req) => req.user?.userId || req.user?.id || req.user?._id || null;

/**
 * GET /api/v1/capital-reconciliation
 */
exports.listReconciliations = async (req, res) => {
  try {
    const companyId = resolveTargetCompanyId(req);
    // No scope means no rows, never all rows.
    if (!companyId) {
      return res.json({ success: true, data: [], total: 0 });
    }

    const filter = {};
    if (req.query.status) filter.status = req.query.status;

    const rows = await CapitalReconciliation.findByCompany(companyId, filter);
    // #979 again: the store's company filter is not the boundary.
    const scoped = (Array.isArray(rows) ? rows : [])
      .filter((r) => String(r?.companyId ?? '') === String(companyId));

    return res.json({ success: true, data: scoped, total: scoped.length });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * GET /api/v1/capital-reconciliation/summary
 *
 * Status counts AND monetary totals.
 *
 * ISSUE #765: WHY THE AMOUNTS WERE ADDED
 *
 * This returned counts only, which is correct for the queue-depth header it was
 * written for. But #765's acceptance criterion is "Summary numbers match
 * backend GET /api/capital-reconciliation/summary", and its widget is five
 * MONETARY rows — Capital in QuickBooks / recorded in OpenCap / Reconciled /
 * Unreconciled / Difference. Counts cannot populate one of them, so the
 * frontend would have had to invent its own aggregation client-side over a
 * paginated list, which silently goes wrong as soon as the list exceeds a page.
 *
 * The counts are KEPT alongside. #766's header and #764's REVIEW_REQUIRED
 * queue depth already read them, so reshaping would break shipped consumers.
 *
 * WHY THIS NEEDS TWO READS
 *
 * `capital_reconciliations` rows carry no amount — they are a join between an
 * `accounting_transactions` row and a capital record. So the totals require
 * resolving each reconciliation's transaction, and the transaction set is also
 * what makes "synced but never matched" countable.
 *
 * THE DEFINITIONS, STATED SO THEY CANNOT DRIFT
 *
 * - quickbooksTotal   every synced transaction, whatever its match state
 * - reconciledTotal   RECONCILED only. A MATCHED row is a SUGGESTION from
 *                     #764's matcher; counting it as reconciled would overstate
 *                     confirmed capital, which is the one figure here a user
 *                     acts on.
 * - ignoredTotal      IGNORED — the user said this is not capital. Excluded
 *                     from unreconciled, or the page keeps a permanent non-zero
 *                     balance no action can clear, which teaches people to
 *                     ignore the number.
 * - unreconciledTotal everything else, INCLUDING transactions with no
 *                     reconciliation row at all (the most common state right
 *                     after a sync).
 * - openCapTotal      capital confirmed against an OpenCap record, i.e. the
 *                     reconciled set.
 * - difference         quickbooksTotal − openCapTotal. NOT reconciled minus
 *                     unreconciled. It is signed on purpose: a negative value
 *                     means OpenCap records capital the books do not show (an
 *                     unfunded SAFE, or a deposit never synced), which is a
 *                     real and material state that clamping would hide.
 */
exports.getSummary = async (req, res) => {
  try {
    const companyId = resolveTargetCompanyId(req);

    const empty = { total: 0 };
    for (const status of CapitalReconciliation.VALID_STATUSES || []) empty[status] = 0;
    Object.assign(empty, {
      reviewRequired: 0,
      quickbooksTotal: 0,
      openCapTotal: 0,
      reconciledTotal: 0,
      unreconciledTotal: 0,
      ignoredTotal: 0,
      difference: 0,
      currency: 'USD',
    });

    if (!companyId) {
      // #970: no resolvable company denies rather than totalling platform-wide.
      // Zeros rather than nulls because #765 lists "No transactions" as a
      // required UI state, and a null renders as a blank or "$null".
      return res.json({ success: true, data: empty });
    }

    const recRows = await CapitalReconciliation.findByCompany(companyId, {});

    // The transaction read is DEGRADABLE, and deliberately not inside the same
    // Promise.all as the reconciliation read.
    //
    // The status counts are the older contract — #766's header and #764's queue
    // depth both read them — so a failure while computing the NEW monetary
    // totals must not take the counts down with it. Returning 500 for the whole
    // endpoint because an amount could not be summed would turn an additive
    // change into a regression for two shipped consumers.
    //
    // Caught here rather than relying on the outer catch so the amounts come
    // back as zeros with the counts intact, and `amountsAvailable: false` says
    // so explicitly — a dashboard can then show the queue and suppress the
    // money row instead of rendering a confident "$0" that looks reconciled.
    let txnRows = [];
    let amountsAvailable = true;
    try {
      if (typeof AccountingTransaction.findByCompany !== 'function') {
        // Guarded rather than assumed: this is how the flaw surfaced, against
        // #766's test double which defines only find/findOne. A bare call
        // raises TypeError, which the outer catch would turn into a 500 and
        // lose the counts.
        throw new Error('AccountingTransaction.findByCompany unavailable');
      }
      txnRows = await AccountingTransaction.findByCompany(companyId, {});
    } catch (err) {
      amountsAvailable = false;
      console.warn(
        `Capital reconciliation summary: transaction totals unavailable for ${companyId}: ${err.message}`
      );
    }

    // #979: ZeroDB read filters substring-match, so 'ainative-studio' can pull
    // 'ainative-studio-team' — both real tenants here. Exact-match both sets.
    const sameCompany = (r) => String(r?.companyId ?? '') === String(companyId);
    const reconciliations = (Array.isArray(recRows) ? recRows : []).filter(sameCompany);
    const transactions = (Array.isArray(txnRows) ? txnRows : []).filter(sameCompany);

    const counts = { total: reconciliations.length };
    for (const status of CapitalReconciliation.VALID_STATUSES || []) counts[status] = 0;
    for (const r of reconciliations) {
      if (r?.status) counts[r.status] = (counts[r.status] || 0) + 1;
    }
    // Camel alias so a dashboard does not have to shout.
    counts.reviewRequired = counts.REVIEW_REQUIRED || 0;

    // Best status per transaction. A transaction can in principle carry more
    // than one reconciliation row (a rejected suggestion followed by a manual
    // link), so RECONCILED wins over IGNORED, which wins over anything
    // provisional — otherwise a stale rejected row could mask a confirmed one.
    const RANK = { RECONCILED: 3, IGNORED: 2 };
    const statusByTxn = new Map();
    for (const r of reconciliations) {
      const key = r?.accountingTransactionId;
      if (!key) continue;
      const incoming = r.status;
      const current = statusByTxn.get(key);
      if (!current || (RANK[incoming] || 1) > (RANK[current] || 1)) {
        statusByTxn.set(key, incoming);
      }
    }

    let quickbooksTotal = 0;
    let reconciledTotal = 0;
    let ignoredTotal = 0;
    let unreconciledTotal = 0;
    let currency = 'USD';

    for (const t of transactions) {
      const amount = toAmount(t?.amount);
      quickbooksTotal += amount;
      if (t?.currency) currency = t.currency;

      const status = statusByTxn.get(t?.transactionId);
      if (status === 'RECONCILED') reconciledTotal += amount;
      else if (status === 'IGNORED') ignoredTotal += amount;
      // No reconciliation row at all also lands here, deliberately.
      else unreconciledTotal += amount;
    }

    const openCapTotal = reconciledTotal;

    return res.json({
      success: true,
      data: {
        ...counts,
        quickbooksTotal,
        openCapTotal,
        reconciledTotal,
        unreconciledTotal,
        ignoredTotal,
        difference: quickbooksTotal - openCapTotal,
        currency,
        amountsAvailable,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * POST /api/v1/capital-reconciliation/:id/confirm
 *
 * Accepts the engine's suggestion. Links only — creates nothing.
 */
exports.confirmMatch = async (req, res) => {
  try {
    const companyId = requireCompany(req, res);
    if (!companyId) return;

    const found = await loadOwnedRow(req, res, companyId);
    if (!found) return;

    // Confirming a row with no suggested record is meaningless — there is
    // nothing to link, and writing RECONCILED would claim a match that has no
    // counterparty record.
    if (!found.capitalRecordId || !found.capitalRecordType) {
      return res.status(400).json({
        success: false,
        error: 'Nothing to confirm: this reconciliation has no suggested capital record. Use /link to attach one.'
      });
    }

    const updated = await CapitalReconciliation.recordDecision(found.reconciliationId, companyId, {
      status: 'RECONCILED',
      matchedBy: actorId(req),
      notes: sanitizeNote(req.body?.notes)
        ?? `Match confirmed by user (confidence ${Number(found.confidenceScore ?? 0).toFixed(2)})`,
    });

    return res.json({ success: true, data: updated });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * POST /api/v1/capital-reconciliation/:id/reject
 *
 * Removes the suggested association. The row goes back to REVIEW_REQUIRED
 * rather than UNMATCHED when the engine had found something, so the dashboard
 * keeps showing it as work to do — a rejected suggestion still needs a correct
 * answer, and dropping it to UNMATCHED would make it look untouched.
 */
exports.rejectMatch = async (req, res) => {
  try {
    const companyId = requireCompany(req, res);
    if (!companyId) return;

    const found = await loadOwnedRow(req, res, companyId);
    if (!found) return;

    const updated = await CapitalReconciliation.recordDecision(found.reconciliationId, companyId, {
      status: 'REVIEW_REQUIRED',
      matchedBy: actorId(req),
      notes: sanitizeNote(req.body?.notes) ?? 'Suggested match rejected by user',
    });

    return res.json({ success: true, data: updated });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * POST /api/v1/capital-reconciliation/:id/ignore
 *
 * Marks the transaction as unrelated to capitalization — an operating expense,
 * a refund, a transfer between the company's own accounts.
 */
exports.ignoreMatch = async (req, res) => {
  try {
    const companyId = requireCompany(req, res);
    if (!companyId) return;

    const found = await loadOwnedRow(req, res, companyId);
    if (!found) return;

    const updated = await CapitalReconciliation.recordDecision(found.reconciliationId, companyId, {
      status: 'IGNORED',
      matchedBy: actorId(req),
      notes: sanitizeNote(req.body?.notes) ?? 'Marked as unrelated to capitalization by user',
    });

    return res.json({ success: true, data: updated });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * POST /api/v1/capital-reconciliation/:id/link
 *
 * Manual link to an existing capital record the user found themselves.
 *
 * The record is VERIFIED TO EXIST AND TO BELONG TO THIS COMPANY before the
 * link is written. `capitalRecordId` is caller-supplied, so without that check
 * a founder could attach their transaction to a rival's SAFE — and the result
 * would then be a confirmed, audited association pointing across a tenant
 * boundary into someone else's cap table.
 */
exports.linkMatch = async (req, res) => {
  try {
    const companyId = requireCompany(req, res);
    if (!companyId) return;

    const found = await loadOwnedRow(req, res, companyId);
    if (!found) return;

    const { capitalRecordType, capitalRecordId } = req.body || {};

    if (!capitalRecordType || !capitalRecordId) {
      return res.status(400).json({
        success: false,
        error: 'capitalRecordType and capitalRecordId are both required'
      });
    }
    const verified = await verifyCapitalRecord(res, companyId, capitalRecordType, capitalRecordId);
    if (!verified.ok) return;

    const updated = await CapitalReconciliation.recordDecision(found.reconciliationId, companyId, {
      status: 'RECONCILED',
      matchedBy: actorId(req),
      capitalRecordType,
      capitalRecordId,
      // Marked as human-sourced: a hand-linked row must not be
      // indistinguishable from a 0.95 engine match, or the next reviewer
      // cannot tell what a person actually verified.
      notes: sanitizeNote(req.body?.notes) ?? 'Manually linked by user',
    });

    return res.json({ success: true, data: updated });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

/**
 * POST /api/v1/capital-reconciliation
 * Issue #1897 (epic #759 MVP acceptance criterion 6).
 *
 * Create a reconciliation row for a transaction the matcher never produced one
 * for, optionally linking it to a capital record in the same call.
 *
 * WHY THIS IS NEEDED, stated precisely, because PR #1905 narrowed the premise.
 *
 * The other four write actions are keyed by `reconciliationId` and go through
 * `loadOwnedRow`, which 404s unless a row already exists. #1905 measured that
 * `reconcileCompany` does create an `UNMATCHED` row for every transaction it
 * processes — so for a transaction the matcher HAS seen, `/link` already works
 * and no new endpoint is needed. That part of #1897's body was wrong, and the
 * fix it shipped was a different one (refusing an unkeyable transaction).
 *
 * What remains is the transaction with NO row at all.
 * `GET /integrations/quickbooks/transactions` (#1683) reports exactly that as
 * `UNRECONCILED` with `reconciliation: null`, and it is reachable: a
 * transaction imported before the matcher first ran, one whose
 * `reconcileCompany` pass errored partway, or one #1905 itself now refuses to
 * key. For those, all four endpoints 404 and criterion 6 is unmet — the
 * dashboard (opencap-frontend#432) has to grey the action out with an
 * "Awaiting next sync" tooltip rather than wire a button that would 404.
 *
 * THIS IS THE FIRST HANDLER ON THIS SURFACE THAT CREATES A ROW. `loadOwnedRow`
 * is where every sibling's tenancy guard lives, and it does not apply when
 * there is no row to load, so the equivalent checks are made explicitly:
 *
 *   - `companyId` comes from the TOKEN via `requireCompany`, never from the
 *     body. Taking it from the body would be #1161/#1162's reassignment shape
 *     at creation time: a caller could mint an audited row, carrying their own
 *     `matchedBy`, into another tenant's reconciliation queue.
 *   - the transaction must exist AND be ours, compared exactly (#979).
 *   - the capital record, when named, goes through the same
 *     `verifyCapitalRecord` the `/link` path uses.
 *
 * #764'S GUARANTEE IS PRESERVED: this creates a reconciliation ROW, never a
 * capital RECORD. A row is a statement about a bank transaction; it does not
 * mint a SAFE, a note, or any equity. The tests assert `SAFE.create` and
 * `ConvertibleNote.create` are never called.
 *
 * A SECOND ROW IS REFUSED (409), not silently created. Two rows describing one
 * transaction would double-count real money against the cap table — the same
 * consequence #1304 fixed for duplicate `accounting_transactions` rows. The
 * refusal returns the existing `reconciliationId`, so the caller can go
 * straight to `/link` instead of having to discover it.
 */
exports.createReconciliation = async (req, res) => {
  try {
    const companyId = requireCompany(req, res);
    if (!companyId) return;

    const { accountingTransactionId, capitalRecordType, capitalRecordId } = req.body || {};

    if (!accountingTransactionId) {
      return res.status(400).json({
        success: false,
        error: 'accountingTransactionId is required'
      });
    }

    // A row naming a record must say which kind, or the link cannot be
    // resolved back to a table later. The model enforces this too; refusing
    // here keeps the error a 400 with a usable message rather than a 500 from
    // a thrown model validation.
    if (capitalRecordId && !capitalRecordType) {
      return res.status(400).json({
        success: false,
        error: 'capitalRecordType is required when capitalRecordId is set'
      });
    }
    if (capitalRecordType && !capitalRecordId) {
      return res.status(400).json({
        success: false,
        error: 'capitalRecordId is required when capitalRecordType is set'
      });
    }

    // The transaction must exist and be ours. Exact comparison for #979's
    // reason, and a foreign transaction answers exactly as an absent one so
    // transaction ids cannot be enumerated across tenants.
    const transaction = await AccountingTransaction.findOne({
      transactionId: accountingTransactionId,
      companyId,
    });
    if (!transaction || String(transaction.companyId ?? '') !== String(companyId)) {
      return res.status(404).json({ success: false, error: 'Transaction not found' });
    }

    // Already reconciled-or-queued? Send them to /link rather than adding a
    // duplicate row for the same money.
    const existing = await CapitalReconciliation.findByTransaction(accountingTransactionId, companyId);
    if (existing && String(existing.companyId ?? '') === String(companyId)) {
      return res.status(409).json({
        success: false,
        error: 'A reconciliation row already exists for this transaction. '
          + 'Use POST /capital-reconciliation/:id/link to change its association.',
        reconciliationId: existing.reconciliationId,
      });
    }

    if (capitalRecordType) {
      const verified = await verifyCapitalRecord(res, companyId, capitalRecordType, capitalRecordId);
      if (!verified.ok) return;
    }

    // A row created with a verified record IS a human decision, so it lands
    // RECONCILED and carries the actor — the same end state `/link` produces,
    // reached in one call instead of two. Without a record it is the neutral
    // UNMATCHED the matcher would have written, which the queue then shows and
    // the other four endpoints can act on.
    const created = await CapitalReconciliation.create({
      companyId,
      accountingTransactionId,
      status: capitalRecordType ? 'RECONCILED' : 'UNMATCHED',
      ...(capitalRecordType ? { capitalRecordType, capitalRecordId } : {}),
      // Human-sourced and attributed: a hand-created row must not be
      // indistinguishable from an engine match, or the next reviewer cannot
      // tell what a person actually verified. No confidenceScore is set — the
      // engine did not score this, and inventing one would misreport it.
      matchedBy: actorId(req),
      matchedAt: capitalRecordType ? new Date().toISOString() : undefined,
      notes: sanitizeNote(req.body?.notes)
        ?? (capitalRecordType
          ? 'Manually created and linked by user'
          : 'Manually created by user for a transaction the matcher had not processed'),
    });

    return res.status(201).json({ success: true, data: created });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};
