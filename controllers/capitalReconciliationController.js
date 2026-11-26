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
const SAFE = require('../models/SAFE');
const ConvertibleNote = require('../models/ConvertibleNote');
const { resolveTargetCompanyId } = require('../middleware/companyScope');

const { VALID_CAPITAL_RECORD_TYPES } = CapitalReconciliation;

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
 * Counts by status, for the dashboard's header. REVIEW_REQUIRED is the number
 * that matters: it is the queue a human has to work through, and #764 routes
 * every sub-HIGH match into it.
 */
exports.getSummary = async (req, res) => {
  try {
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return res.json({ success: true, data: { total: 0 } });
    }

    const rows = await CapitalReconciliation.findByCompany(companyId, {});
    const scoped = (Array.isArray(rows) ? rows : [])
      .filter((r) => String(r?.companyId ?? '') === String(companyId));

    const counts = { total: scoped.length };
    for (const status of CapitalReconciliation.VALID_STATUSES || []) counts[status] = 0;
    for (const r of scoped) {
      if (r?.status) counts[r.status] = (counts[r.status] || 0) + 1;
    }
    // Camel alias so a dashboard does not have to shout.
    counts.reviewRequired = counts.REVIEW_REQUIRED || 0;

    return res.json({ success: true, data: counts });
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
    if (!VALID_CAPITAL_RECORD_TYPES.includes(capitalRecordType)) {
      return res.status(400).json({
        success: false,
        error: `Invalid capitalRecordType. Must be one of: ${VALID_CAPITAL_RECORD_TYPES.join(', ')}`
      });
    }

    const binding = LINKABLE_RECORD_MODELS[capitalRecordType];
    if (!binding) {
      // A declared type with no verified mapping yet. Refusing is the honest
      // answer: linking without being able to confirm the record exists and is
      // ours would be exactly the cross-tenant write this check prevents.
      return res.status(400).json({
        success: false,
        error: `Linking ${capitalRecordType} records is not supported yet — only ${Object.keys(LINKABLE_RECORD_MODELS).join(', ')} can be verified today.`
      });
    }

    const record = await binding.model.findOne({ [binding.idField]: capitalRecordId });
    if (!record) {
      return res.status(404).json({ success: false, error: 'Capital record not found' });
    }
    // Exact comparison, same #979 reason as above.
    if (String(record.companyId ?? '') !== String(companyId)) {
      // Same answer as absent, so ids cannot be probed across tenants.
      return res.status(404).json({ success: false, error: 'Capital record not found' });
    }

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
