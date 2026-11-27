'use strict';

/**
 * Capital Reconciliation Service — the matching engine.
 * Issue #764 (epic #759). PRD: docs/prd/QUICKBOOKS_INTEGRATION_PRD.md §3, §5.
 *
 * Compares synced `accounting_transactions` against OpenCap capital records
 * and writes `capital_reconciliations` rows describing the candidate match.
 *
 * THE HARD RULE FROM THE PRD, and the constraint that shapes this whole file:
 *
 *   "do NOT automatically modify capitalization records based solely on a
 *    low-confidence match."
 *
 * This service NEVER modifies a capital record at any tier — not even a HIGH
 * one. It only writes reconciliation rows. Confirming a match is a separate,
 * user-initiated action (#766). A reconciliation engine that silently attaches
 * a bank deposit to the wrong SAFE is worse than one that matches nothing,
 * because the cap table is the system of record for who owns the company: a
 * false negative is a review task, a false positive is a misstatement of
 * ownership. Everything below is biased accordingly.
 *
 * THRESHOLDS ARE NOT DEFINED HERE. #761 put `CONFIDENCE`, `confidenceTier()`
 * and `isAutoMatchable()` on models/CapitalReconciliation.js specifically so
 * this engine would not hardcode them — its comment says the HIGH floor
 * "matters beyond labelling". They are imported, so changing the policy is a
 * one-place edit.
 */

const { v4: uuidv4 } = require('uuid');

const CapitalReconciliation = require('../models/CapitalReconciliation');
const AccountingTransaction = require('../models/AccountingTransaction');
const SAFE = require('../models/SAFE');
const ConvertibleNote = require('../models/ConvertibleNote');

const { CONFIDENCE, confidenceTier, isAutoMatchable } = CapitalReconciliation;

/**
 * Date tolerance for "within tolerance" (HIGH) vs "nearby" (MEDIUM), in days.
 *
 * Configurable per the requirements. A wire posting a few days after a SAFE is
 * signed is the normal case, not a weak signal — bank settlement lags
 * execution — so the HIGH window is deliberately not zero.
 */
const DEFAULT_EXACT_DATE_TOLERANCE_DAYS = 5;
const DEFAULT_NEARBY_DATE_TOLERANCE_DAYS = 30;

/** Amounts are money: compared to the cent, never with === on floats. */
const AMOUNT_EPSILON = 0.005;

/**
 * Signal weights. They sum such that all three strong signals clear the HIGH
 * floor (0.9), any two clear MEDIUM (0.6), and one alone does not.
 *
 * Amount carries the most because it is the only signal that is objectively
 * either right or wrong — an entity name is a string humans typed twice, and a
 * date is a range. A match on name and date but NOT amount is specifically the
 * dangerous case (a $5,000 deposit against a $50,000 SAFE), so amount is
 * required for any tier above LOW.
 */
const WEIGHT = {
  AMOUNT_EXACT: 0.5,
  ENTITY_EXACT: 0.3,
  ENTITY_APPROX: 0.15,
  DATE_EXACT: 0.2,
  DATE_NEARBY: 0.1,
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Normalise a company-ish name for comparison: case, punctuation, suffixes. */
function normaliseEntity(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[.,'"]/g, '')
    .replace(/\b(llc|l\.l\.c|inc|incorporated|corp|corporation|ltd|limited|lp|llp|co|company|ventures?|capital|partners?|fund|holdings?)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Compare two entity names.
 *
 * Returns 'exact' | 'approx' | 'none'. "Acme Ventures" vs "Acme Ventures LLC"
 * is approx, not exact: the PRD puts "approximate investor/entity match" at
 * MEDIUM, and treating a suffix difference as exact would promote it to HIGH
 * and make it auto-matchable — exactly what the hard rule forbids.
 */
function compareEntity(a, b) {
  const rawA = String(a ?? '').trim();
  const rawB = String(b ?? '').trim();
  if (!rawA || !rawB) return 'none';

  if (rawA.toLowerCase() === rawB.toLowerCase()) return 'exact';

  const normA = normaliseEntity(rawA);
  const normB = normaliseEntity(rawB);
  if (!normA || !normB) return 'none';
  if (normA === normB) return 'approx';
  // One contained in the other ("Acme" vs "Acme Growth") — a real signal, but
  // only ever approximate.
  if (normA.includes(normB) || normB.includes(normA)) return 'approx';

  return 'none';
}

/** Compare two dates. Returns 'exact' | 'nearby' | 'none'. */
function compareDate(a, b, opts = {}) {
  const exactDays = opts.exactDateToleranceDays ?? DEFAULT_EXACT_DATE_TOLERANCE_DAYS;
  const nearbyDays = opts.nearbyDateToleranceDays ?? DEFAULT_NEARBY_DATE_TOLERANCE_DAYS;

  const tA = new Date(a).getTime();
  const tB = new Date(b).getTime();
  if (!Number.isFinite(tA) || !Number.isFinite(tB)) return 'none';

  const diffDays = Math.abs(tA - tB) / DAY_MS;
  if (diffDays <= exactDays) return 'exact';
  if (diffDays <= nearbyDays) return 'nearby';
  return 'none';
}

/** Money comparison to the cent. */
function amountsMatch(a, b) {
  const nA = Number(a);
  const nB = Number(b);
  if (!Number.isFinite(nA) || !Number.isFinite(nB)) return false;
  return Math.abs(Math.abs(nA) - Math.abs(nB)) < AMOUNT_EPSILON;
}

/**
 * Score one transaction against one candidate.
 *
 * Returns `{ score, signals }`. `signals` is the explanation the dashboard
 * renders — an explicit requirement, and the thing that makes a sub-HIGH match
 * reviewable rather than just a number somebody has to trust.
 */
function scoreCandidate(transaction, candidate, opts = {}) {
  const amount = amountsMatch(transaction?.amount, candidate.amount);
  const entity = compareEntity(transaction?.counterparty, candidate.entityName);
  const date = compareDate(transaction?.transactionDate, candidate.date, opts);

  // AMOUNT IS A PRECONDITION for anything above LOW. A name-and-date match on
  // the wrong amount is not a partial match of the right record; it is a
  // different transaction that happens to involve the same investor.
  let score = 0;
  if (amount) {
    score += WEIGHT.AMOUNT_EXACT;
    if (entity === 'exact') score += WEIGHT.ENTITY_EXACT;
    else if (entity === 'approx') score += WEIGHT.ENTITY_APPROX;

    if (date === 'exact') score += WEIGHT.DATE_EXACT;
    else if (date === 'nearby') score += WEIGHT.DATE_NEARBY;
  } else {
    // No amount match: at most a weak metadata resemblance, which must land
    // below the MEDIUM floor so it can never be auto-applied.
    if (entity === 'exact') score += WEIGHT.ENTITY_APPROX;
    else if (entity === 'approx') score += WEIGHT.ENTITY_APPROX / 2;
    if (date === 'exact') score += WEIGHT.DATE_NEARBY;
  }

  // Clamp: never let weight drift push a sub-threshold match over a floor.
  score = Math.min(Math.max(Number.isFinite(score) ? score : 0, 0), 1);

  return {
    score,
    signals: {
      amount: amount ? 'exact' : 'mismatch',
      entity,
      date,
      transactionAmount: Number(transaction?.amount) || 0,
      candidateAmount: Number(candidate.amount) || 0,
      transactionCounterparty: transaction?.counterparty ?? null,
      candidateEntityName: candidate.entityName ?? null,
    },
  };
}

/**
 * Human-readable explanation, stored alongside the structured signals so the
 * row is legible even where only `notes` is surfaced.
 */
function explain(signals, score) {
  const parts = [
    `amount ${signals.amount}`,
    `entity ${signals.entity}`,
    `date ${signals.date}`,
  ];
  return `${confidenceTier(score)} confidence (${score.toFixed(2)}): ${parts.join(', ')}`;
}

/**
 * Gather candidate capital records for a company, normalised to one shape.
 *
 * Each read is independently fault-tolerant: one unreachable table should
 * degrade matching for that record type, not abort the whole run and leave a
 * company with no reconciliation at all.
 */
async function gatherCandidates(companyId) {
  const candidates = [];

  const safeRead = async (label, fn) => {
    try {
      const rows = await fn();
      return Array.isArray(rows) ? rows : [];
    } catch (error) {
      console.error(`[reconciliation #764] ${label} read failed for ${companyId}:`, error.message);
      return [];
    }
  };

  const safes = await safeRead('SAFE', () => SAFE.find({ companyId }));
  for (const s of safes) {
    // Tenancy re-asserted EXACTLY in memory. ZeroDB substring-matches string
    // fields on reads (#979), so a filter for 'ainative-studio' also returns
    // 'ainative-studio-team' rows — and attaching a sibling tenant's SAFE to
    // this company's deposit would be a cross-tenant write into a cap table.
    if (String(s?.companyId ?? '') !== String(companyId)) continue;
    candidates.push({
      type: 'safe',
      id: s.safeId || s.row_id || s._id,
      amount: s.investmentAmount,
      entityName: s.investorName,
      date: s.issueDate || s.createdAt,
    });
  }

  const notes = await safeRead('ConvertibleNote', () => ConvertibleNote.find({ companyId }));
  for (const n of notes) {
    if (String(n?.companyId ?? '') !== String(companyId)) continue;
    candidates.push({
      type: 'convertible_note',
      id: n.noteId || n.row_id || n._id,
      amount: n.principalAmount ?? n.investmentAmount,
      entityName: n.investorName,
      date: n.issueDate || n.createdAt,
    });
  }

  return candidates;
}

/**
 * Reconcile every synced transaction for one company.
 *
 * @param {string} companyId - resolved by the caller from the JWT, never from
 *   a request body. This function refuses a falsy value rather than running
 *   unscoped (#970 applied to a write path).
 * @param {Object} [options] - { exactDateToleranceDays, nearbyDateToleranceDays }
 */
async function reconcileCompany(companyId, options = {}) {
  if (!companyId) {
    throw new Error('reconcileCompany requires a companyId: refusing to reconcile without a company scope');
  }

  const results = { transactionsProcessed: 0, matched: 0, reviewRequired: 0, unmatched: 0, errors: [] };

  const transactions = await AccountingTransaction.find({ companyId });
  const rows = Array.isArray(transactions) ? transactions : [];

  const candidates = await gatherCandidates(companyId);

  for (const transaction of rows) {
    // Same exact-match reason as the candidates above.
    if (String(transaction?.companyId ?? '') !== String(companyId)) continue;

    results.transactionsProcessed += 1;

    try {
      // #1897: `transactionId || row_id` ONLY — and the same two fields, in the
      // same order, that accountingTransactionController's `transactionKey`
      // reads. A row keyed on anything the reader cannot recompute is a row the
      // reader can never join, so the transaction shows `reconciliation: null`
      // forever while the row still counts toward the queue.
      //
      // The dropped `|| transaction._id` was dead either way: ZeroDB rows carry
      // only `row_id`, never `_id`. Keeping it would have been a third spelling
      // for the reader to miss.
      const txId = transaction.transactionId || transaction.row_id;

      // #1897: refuse a transaction we cannot key, rather than writing an
      // unjoinable row. Two things went wrong when txId was undefined, and the
      // second is the dangerous one:
      //
      //   1. `create({ accountingTransactionId: undefined })` wrote a row no
      //      reader could ever find (`findByTransaction` returns null for a
      //      falsy key, and the controller does not even ask when its own key
      //      is falsy). Measured: row written, never joinable.
      //
      //   2. The idempotence lookup below DEGRADED INTO A COMPANY-WIDE MATCH.
      //      `{ companyId, accountingTransactionId: undefined }` serialises to
      //      `{"companyId":"..."}` — the undefined term vanishes (#1033's
      //      shape) — so it matched the company's FIRST reconciliation row,
      //      `existing` was truthy, and this transaction was silently skipped.
      //      Measured: JSON.stringify drops the key entirely.
      //
      // So an unkeyable transaction either orphaned a row or was dropped with
      // no record. Counting it as an error makes it visible in `results.errors`
      // the way any other per-row failure is, which is what the caller already
      // surfaces.
      if (!txId) {
        results.errors.push(
          'Skipped a transaction with no transactionId or row_id: cannot key a '
          + 'reconciliation row that the transactions endpoint could join back.'
        );
        continue;
      }

      // IDEMPOTENCE. This runs after every sync, so it sees the same
      // transactions repeatedly. Creating a row per run would multiply the
      // dashboard's review queue; and a RECONCILED or IGNORED row is a HUMAN
      // verdict (#766) that a later engine run must never revert to a
      // suggestion.
      // eslint-disable-next-line no-await-in-loop
      const existing = await CapitalReconciliation.findOne({
        companyId,
        accountingTransactionId: txId,
      });
      if (existing) continue;

      let best = null;
      for (const candidate of candidates) {
        const { score, signals } = scoreCandidate(transaction, candidate, options);
        if (!best || score > best.score) best = { score, signals, candidate };
      }

      const score = best ? best.score : 0;
      const tier = confidenceTier(score);

      // Only a HIGH match is recorded as MATCHED, and even that does not touch
      // the capital record — see the file header.
      let status;
      if (!best || score < CONFIDENCE.LOW) status = 'UNMATCHED';
      else if (isAutoMatchable(score)) status = 'MATCHED';
      else status = 'REVIEW_REQUIRED';

      const attach = status !== 'UNMATCHED' && best;

      // eslint-disable-next-line no-await-in-loop
      await CapitalReconciliation.create({
        reconciliationId: `rec_${uuidv4()}`,
        companyId,
        accountingTransactionId: txId,
        capitalRecordType: attach ? best.candidate.type : undefined,
        capitalRecordId: attach ? best.candidate.id : undefined,
        confidenceScore: attach ? score : 0,
        status,
        matchSignals: attach ? best.signals : null,
        notes: attach ? explain(best.signals, score) : 'No candidate capital record matched',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      if (status === 'MATCHED') results.matched += 1;
      else if (status === 'REVIEW_REQUIRED') results.reviewRequired += 1;
      else results.unmatched += 1;
    } catch (error) {
      // Per-transaction: one bad row must not abort a run over hundreds, and
      // the caller gets a reason for that row.
      results.errors.push(
        `Failed to reconcile ${transaction?.transactionId || 'unknown'}: ${error.message}`
      );
    }
  }

  return results;
}

module.exports = {
  reconcileCompany,
  // Exported for tests and for #766's actions API, which needs the same
  // scoring to re-explain a suggestion.
  scoreCandidate,
  compareEntity,
  compareDate,
  amountsMatch,
  normaliseEntity,
  DEFAULT_EXACT_DATE_TOLERANCE_DAYS,
  DEFAULT_NEARBY_DATE_TOLERANCE_DAYS,
};
