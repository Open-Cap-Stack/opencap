/**
 * CapitalReconciliation Model
 * Issue #761 (epic #759): QuickBooks Integration + Capital Reconciliation
 * Spec: docs/prd/QUICKBOOKS_INTEGRATION_PRD.md sections 4, 5, 6, 7
 *
 * Links an imported accounting transaction to an OpenCap capital record —
 * or records that no such link exists yet. One row per transaction under
 * consideration; the row is the reconciliation state machine.
 *
 * Tenancy is `companyId`, not the PRD's `organization_id`: see the note in
 * AccountingConnection.js.
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

/**
 * Statuses, verbatim from PRD section 4.
 *   UNMATCHED       — imported, no candidate found
 *   REVIEW_REQUIRED — candidate found but not confident enough to assert
 *   MATCHED         — system proposed a link, awaiting a human
 *   RECONCILED      — a human confirmed the link
 *   IGNORED         — a human said this transaction is not capital activity
 */
const VALID_STATUSES = [
  'MATCHED',
  'UNMATCHED',
  'REVIEW_REQUIRED',
  'RECONCILED',
  'IGNORED',
];

/**
 * OpenCap record types a transaction can reconcile against (PRD section 3).
 */
const VALID_CAPITAL_RECORD_TYPES = [
  'safe',
  'convertible_note',
  'equity_financing',
  'stock_purchase',
  'investor_contribution',
  'spv_contribution',
  'investor_distribution',
];

/**
 * Confidence tiers from PRD section 5. Scores are 0-1.
 *
 * The HIGH floor matters beyond labelling: the PRD forbids modifying
 * capitalization records on a low-confidence match alone, so the threshold is
 * named here rather than left as a literal in the matching engine.
 */
const CONFIDENCE = {
  HIGH: 0.9,
  MEDIUM: 0.6,
  LOW: 0.3,
};

const validators = {
  isValidStatus: (s) => VALID_STATUSES.includes(s),
  isValidCapitalRecordType: (t) => VALID_CAPITAL_RECORD_TYPES.includes(t),
  isValidConfidence: (c) => typeof c === 'number' && c >= 0 && c <= 1,
};

/**
 * Tier for a score. Anything below LOW is treated as no match at all.
 * @returns {'high'|'medium'|'low'|'none'}
 */
function confidenceTier(score) {
  if (typeof score !== 'number' || Number.isNaN(score)) return 'none';
  if (score >= CONFIDENCE.HIGH) return 'high';
  if (score >= CONFIDENCE.MEDIUM) return 'medium';
  if (score >= CONFIDENCE.LOW) return 'low';
  return 'none';
}

/**
 * Whether a score is strong enough to auto-propose a link rather than ask
 * for review. Deliberately conservative: the PRD's rule is that a
 * low-confidence match must not drive a capitalization change on its own.
 */
function isAutoMatchable(score) {
  return confidenceTier(score) === 'high';
}

const capitalReconciliationSchema = {
  reconciliationId: { type: 'string', required: true, unique: true },
  companyId: { type: 'string', required: true },
  accountingTransactionId: { type: 'string', required: true },
  // Null until a candidate exists — an UNMATCHED row is a real, useful state,
  // not a missing record.
  capitalRecordType: { type: 'string', enum: VALID_CAPITAL_RECORD_TYPES },
  capitalRecordId: { type: 'string' },
  confidenceScore: { type: 'number' },
  status: { type: 'string', required: true, enum: VALID_STATUSES, default: 'UNMATCHED' },
  // Issue #764: the structured reason a match was suggested — the engine's
  // amount / entity / date signals. An explicit requirement of #764 ("must be
  // able to explain WHY a match was suggested") and not decoration: every tier
  // below HIGH is REVIEW_REQUIRED, and a reviewer cannot act on a bare
  // confidence number. `notes` carries the same thing as a sentence, for
  // surfaces that only render text.
  matchSignals: { type: 'object' },
  // userId of whoever confirmed/rejected/ignored; absent while the row is
  // still only a system suggestion.
  matchedBy: { type: 'string' },
  matchedAt: { type: 'date' },
  notes: { type: 'string' },
  createdAt: { type: 'date' },
  updatedAt: { type: 'date' },
};

const baseModel = createModel('capital_reconciliations', capitalReconciliationSchema);

const CapitalReconciliation = {
  ...baseModel,
  tableName: 'capital_reconciliations',
  schema: capitalReconciliationSchema,
  validators,
  VALID_STATUSES,
  VALID_CAPITAL_RECORD_TYPES,
  CONFIDENCE,
  confidenceTier,
  isAutoMatchable,

  async create(data) {
    if (!data || !data.companyId) {
      throw new Error('companyId is required');
    }
    if (!data.accountingTransactionId) {
      throw new Error('accountingTransactionId is required');
    }
    if (data.status && !validators.isValidStatus(data.status)) {
      throw new Error(`Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}`);
    }
    if (
      data.capitalRecordType &&
      !validators.isValidCapitalRecordType(data.capitalRecordType)
    ) {
      throw new Error(
        `Invalid capitalRecordType. Must be one of: ${VALID_CAPITAL_RECORD_TYPES.join(', ')}`
      );
    }
    if (
      data.confidenceScore !== undefined &&
      !validators.isValidConfidence(data.confidenceScore)
    ) {
      throw new Error('confidenceScore must be a number between 0 and 1');
    }

    // A row that names a capital record must say which kind, or the link
    // cannot be resolved back to a table later.
    if (data.capitalRecordId && !data.capitalRecordType) {
      throw new Error('capitalRecordType is required when capitalRecordId is set');
    }

    const now = new Date().toISOString();
    return baseModel.create.call(baseModel, {
      ...data,
      reconciliationId: data.reconciliationId || `recon-${uuidv4()}`,
      status: data.status || 'UNMATCHED',
      createdAt: data.createdAt || now,
      updatedAt: now,
    });
  },

  /**
   * The reconciliation row for an imported transaction, scoped to a company.
   */
  async findByTransaction(accountingTransactionId, companyId) {
    if (!accountingTransactionId || !companyId) return null;
    return baseModel.findOne.call(baseModel, { accountingTransactionId, companyId });
  },

  /**
   * List a company's reconciliations, optionally by status.
   * A falsy companyId returns nothing rather than querying unscoped
   * (#832/#834/#845-858).
   *
   * Issue #1683 follow-up: `limit`/`skip` are PAGINATION, not filter fields
   * -- same bug and same fix as AccountingTransaction.findByCompany. This
   * used to forward its entire second argument as part of the single
   * `query` object passed to `baseModel.find(query, options)`, so a caller
   * passing `{ limit: 1000 }` (accountingTransactionController.
   * listTransactions does, as of this same issue) asked ZeroDB to match
   * rows whose `limit` FIELD equals 1000 -- no real row has one -- silently
   * returning zero rows instead of a large page. `status`-only callers
   * (listReconciliations, getSummary) were unaffected by this bug but were
   * silently capped at baseModel.find's default 100 rows; this fix lifts
   * that cap for them too.
   */
  async findByCompany(companyId, filter = {}) {
    if (!companyId) return [];
    const { limit, skip, ...rest } = filter;
    const options = {};
    if (limit !== undefined) options.limit = limit;
    if (skip !== undefined) options.skip = skip;
    return baseModel.find.call(baseModel, { companyId, ...rest }, options);
  },

  /**
   * Rows still needing a human: proposed matches and anything flagged for
   * review. Excludes RECONCILED and IGNORED, which are both settled.
   */
  async findPending(companyId) {
    if (!companyId) return [];
    const rows = await baseModel.find.call(baseModel, { companyId });
    return (rows || []).filter(
      (r) => r.status === 'MATCHED' || r.status === 'REVIEW_REQUIRED' || r.status === 'UNMATCHED'
    );
  },

  /**
   * Record a human decision on a row.
   *
   * Takes the actor's userId so the audit trail the PRD requires (section 9)
   * has something to record. Refuses an unknown status rather than writing a
   * value the dashboard cannot render.
   *
   * ISSUE #2084: THE LINK FIELDS ARE PART OF THE DECISION.
   *
   * This destructured `{ status, matchedBy, notes }` while
   * `capitalReconciliationController.linkMatch` passed five fields. So
   * `POST /capital-reconciliation/:id/link` — the endpoint whose entire purpose
   * is attaching a capital record a user located themselves — set the row to
   * RECONCILED, wrote the note "Manually linked by user", returned 200, and
   * never persisted the link. Measured on the real model: the `PUT`'s
   * `row_data` carried status/matchedBy/matchedAt/notes and neither
   * `capitalRecordType` nor `capitalRecordId`.
   *
   * Two consequences, and the second is why this is not merely a dropped field:
   *
   *   1. `getSummary` sums a transaction into `reconciledTotal` (and thus
   *      `openCapTotal`) on `status === 'RECONCILED'` alone, so the money
   *      counted as capital confirmed against an OpenCap record while pointing
   *      at no record at all, and `difference` silently closed.
   *   2. `confirmMatch` guards on exactly these two fields and answers
   *      "Nothing to confirm ... Use /link to attach one" — the endpoint that
   *      had just failed. Meanwhile RECONCILED had already removed the row from
   *      `findPending`, so it left the review queue with no way back.
   *
   * ABSENT MEANS UNCHANGED, NOT CLEARED. `/reject` and `/ignore` pass no link
   * fields, and the engine's suggestion is what the next reviewer reads to
   * understand why a row was flagged — so a decision that names no record
   * leaves whatever is there alone. (Deliberately NOT implementing the clearing
   * `/reject` documents: the base model has no `$unset` at all, so that is a
   * separate change with its own decision, recorded on #2084.)
   *
   * Validated the same way `create` validates them, for the same reasons: an
   * out-of-enum type cannot be resolved back to a table, and an id with no type
   * does not say which table to resolve it in. The update path must not be the
   * hole in an invariant the create path enforces.
   */
  async recordDecision(
    reconciliationId,
    companyId,
    { status, matchedBy, notes, capitalRecordType, capitalRecordId }
  ) {
    if (!reconciliationId || !companyId) {
      throw new Error('reconciliationId and companyId are required');
    }
    if (!validators.isValidStatus(status)) {
      throw new Error(`Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}`);
    }
    if (capitalRecordType !== undefined && !validators.isValidCapitalRecordType(capitalRecordType)) {
      throw new Error(
        `Invalid capitalRecordType. Must be one of: ${VALID_CAPITAL_RECORD_TYPES.join(', ')}`
      );
    }
    // Same invariant as `create`: a row naming a record must say which kind, or
    // the link cannot be resolved back to a table later. Checked BEFORE the
    // write, so a rejected shape leaves the row as it was rather than half-set.
    if (capitalRecordId !== undefined && capitalRecordType === undefined) {
      throw new Error('capitalRecordType is required when capitalRecordId is set');
    }

    const update = {
      status,
      updatedAt: new Date().toISOString(),
    };
    if (matchedBy) {
      update.matchedBy = matchedBy;
      update.matchedAt = new Date().toISOString();
    }
    if (notes !== undefined) update.notes = notes;
    if (capitalRecordType !== undefined) update.capitalRecordType = capitalRecordType;
    if (capitalRecordId !== undefined) update.capitalRecordId = capitalRecordId;

    return baseModel.findOneAndUpdate.call(
      baseModel,
      { reconciliationId, companyId },
      { $set: update },
      { new: true }
    );
  },
};

module.exports = CapitalReconciliation;
