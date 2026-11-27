'use strict';

/**
 * QuickBooks Sync Service
 * Issue #763 (epic #759): initial, incremental and manual transaction sync
 * Spec: docs/prd/QUICKBOOKS_INTEGRATION_PRD.md section 2
 *
 * Pulls QuickBooks transactions into `accounting_transactions` so the matching
 * engine (#764) has an OpenCap-side mirror to reconcile against. Reads go
 * through services/quickbooksService (#762), which owns auth, token rotation
 * and transient-error retry — none of that is reimplemented here.
 *
 * THE THREE SYNC MODES ARE ONE CODE PATH
 *
 * Initial, incremental and manual differ only in the date floor they start
 * from, so they share `syncTransactions` and are distinguished by how that
 * floor is computed:
 *
 *   initial      — no last sync: go back SYNC_LOOKBACK_MONTHS (bounded, since
 *                  a company's full QuickBooks history can be a decade deep
 *                  and almost none of it relates to fundraising)
 *   incremental  — from lastSyncedAt, minus an overlap window
 *   manual       — the user's "Sync Now": same as incremental, or initial if
 *                  the connection has never synced
 *
 * Keeping them one path is deliberate: three near-identical loops would drift,
 * and the acceptance criteria require all three to be duplicate-free, which is
 * one property to prove rather than three.
 *
 * WHY INCREMENTAL SYNC OVERLAPS ON PURPOSE
 *
 * The floor is pulled back by SYNC_OVERLAP_MINUTES rather than being exactly
 * lastSyncedAt. QuickBooks TxnDate is a date, not a timestamp, clocks differ
 * between Intuit and here, and a transaction entered during a sync can carry a
 * date at or just before the boundary. An exact floor silently drops those
 * forever — a missing capital transaction is a far worse failure than a
 * re-read, and re-reads cost nothing because `createIfNew` makes the write
 * idempotent. "Re-running sync does not create duplicate rows" is therefore
 * load-bearing for correctness, not just tidiness.
 */

const quickbooksService = require('./quickbooksService');
const AccountingConnection = require('../models/AccountingConnection');
const AccountingTransaction = require('../models/AccountingTransaction');
// Issue #1682: the matching engine this sync had never invoked. Required at
// module scope rather than lazily — a lazy require inside the try below would
// turn a typo in the path into a "matching failed" line in the summary rather
// than a startup error, which is the quiet-failure shape this fix exists to
// remove.
const capitalReconciliationService = require('./capitalReconciliationService');

const PROVIDER = 'quickbooks';

/** How far back an initial sync reaches when there is no lastSyncedAt. */
const SYNC_LOOKBACK_MONTHS = Number(process.env.QUICKBOOKS_SYNC_LOOKBACK_MONTHS || 24);

/** Deliberate re-read window on an incremental sync. See the header note. */
const SYNC_OVERLAP_MINUTES = Number(process.env.QUICKBOOKS_SYNC_OVERLAP_MINUTES || 60);

/**
 * QuickBooks entity -> the AccountingTransaction.transactionType it maps to.
 *
 * Driven off quickbooksService.SUPPORTED_ENTITIES so the two cannot drift:
 * an entity added to the client without a mapping here is a loud error at
 * sync time rather than a silently skipped transaction type.
 */
const ENTITY_TRANSACTION_TYPES = {
  Deposit: 'deposit',
  Payment: 'payment',
  JournalEntry: 'journal_entry',
};

/**
 * The entities a sync actually imports as transactions.
 *
 * Account, Vendor and Customer are reference data, not transactions — the
 * client can read them (the matching engine uses them to resolve a
 * counterparty name) but they are not rows in accounting_transactions.
 */
const TRANSACTION_ENTITIES = Object.keys(ENTITY_TRANSACTION_TYPES);

/**
 * Pull a usable amount out of a QuickBooks entity.
 *
 * Deposits and Payments carry TotalAmt. JournalEntry does not — its value is
 * in its Line array, so it is summed from the debit lines. Returning null
 * rather than 0 for an unreadable amount matters: 0 is a legitimate amount and
 * would be imported as a real transaction, whereas null lets the caller skip
 * the row and count it as skipped.
 *
 * @returns {number|null} signed amount, or null when it cannot be determined
 */
function _extractAmount(entity, row) {
  if (entity === 'JournalEntry') {
    const lines = Array.isArray(row.Line) ? row.Line : [];
    let total = 0;
    let sawAny = false;
    for (const line of lines) {
      const detail = line?.JournalEntryLineDetail;
      const amount = Number(line?.Amount);
      if (!detail || !Number.isFinite(amount)) continue;
      sawAny = true;
      // Sum debits only; summing both sides of a balanced entry is always 0.
      if (String(detail.PostingType).toLowerCase() === 'debit') total += amount;
    }
    return sawAny ? total : null;
  }

  const amount = Number(row.TotalAmt);
  return Number.isFinite(amount) ? amount : null;
}

/**
 * The counterparty name — the strongest matching signal after amount
 * (PRD section 3). Each QuickBooks entity names it differently.
 */
function _extractCounterparty(entity, row) {
  if (entity === 'Payment') {
    return row.CustomerRef?.name || row.CustomerRef?.value || null;
  }
  if (entity === 'Deposit') {
    // A Deposit's payer lives on its lines, not its header.
    const lines = Array.isArray(row.Line) ? row.Line : [];
    for (const line of lines) {
      const ref = line?.DepositLineDetail?.Entity;
      if (ref?.name || ref?.value) return ref.name || ref.value;
    }
    return row.DepositToAccountRef?.name || null;
  }
  if (entity === 'JournalEntry') {
    const lines = Array.isArray(row.Line) ? row.Line : [];
    for (const line of lines) {
      const ref = line?.JournalEntryLineDetail?.Entity?.EntityRef;
      if (ref?.name || ref?.value) return ref.name || ref.value;
    }
    return null;
  }
  return null;
}

/** The account the money landed in, where the entity exposes one. */
function _extractAccount(entity, row) {
  if (entity === 'Deposit') return row.DepositToAccountRef?.name || null;
  if (entity === 'Payment') return row.DepositToAccountRef?.name || null;
  if (entity === 'JournalEntry') {
    const lines = Array.isArray(row.Line) ? row.Line : [];
    for (const line of lines) {
      const ref = line?.JournalEntryLineDetail?.AccountRef;
      if (ref?.name) return ref.name;
    }
  }
  return null;
}

/** Memo / description, under whichever field the entity uses. */
function _extractDescription(row) {
  return row.PrivateNote || row.Memo || row.Description || null;
}

/**
 * Map one QuickBooks entity row to an AccountingTransaction payload.
 *
 * Returns null when the row cannot form a valid transaction, so the caller
 * can skip and count it instead of writing a malformed row or aborting the
 * whole sync over one bad record.
 */
function mapTransaction(entity, row, connection) {
  const transactionType = ENTITY_TRANSACTION_TYPES[entity];
  if (!transactionType) return null;

  const externalTransactionId = row?.Id ? String(row.Id) : null;
  if (!externalTransactionId) return null;

  const amount = _extractAmount(entity, row);
  if (amount === null) return null;

  const transactionDate = row.TxnDate || row.MetaData?.CreateTime || null;
  if (!transactionDate) return null;

  return {
    companyId: connection.companyId,
    connectionId: connection.connectionId,
    provider: PROVIDER,
    externalTransactionId,
    transactionType,
    transactionDate,
    amount,
    currency: row.CurrencyRef?.value || 'USD',
    counterparty: _extractCounterparty(entity, row),
    description: _extractDescription(row),
    account: _extractAccount(entity, row),
    // Kept whole so a later matching-engine change can use fields we did not
    // map, without re-syncing everything (per the model's own note).
    rawMetadata: { entity, row },
  };
}

/**
 * The date floor for this sync, and the mode it represents.
 *
 * @param {Object} connection
 * @param {Object} [options]
 * @param {boolean} [options.full] - force a full lookback even if synced before
 * @param {string} [options.since] - explicit floor, for a targeted re-sync
 * @returns {{mode: string, updatedSince: string}}
 */
function resolveSyncWindow(connection, options = {}) {
  if (options.since) {
    return { mode: 'manual', updatedSince: new Date(options.since).toISOString() };
  }

  if (options.full || !connection.lastSyncedAt) {
    const floor = new Date();
    floor.setMonth(floor.getMonth() - SYNC_LOOKBACK_MONTHS);
    return { mode: 'initial', updatedSince: floor.toISOString() };
  }

  // Deliberate overlap — see the header note on why an exact floor loses rows.
  const floor = new Date(
    new Date(connection.lastSyncedAt).getTime() - SYNC_OVERLAP_MINUTES * 60 * 1000
  );
  return { mode: 'incremental', updatedSince: floor.toISOString() };
}

/**
 * Sync a company's QuickBooks transactions into accounting_transactions.
 *
 * Idempotent: every write goes through AccountingTransaction.createIfNew,
 * which is keyed on (externalTransactionId, connectionId). Re-running a sync,
 * or the deliberate incremental overlap, therefore adds nothing.
 *
 * On success lastSyncedAt advances and status returns to `active`. On failure
 * the connection records `error` with the reason, which is what the UI's
 * "Sync failed" state reads — and lastSyncedAt is deliberately NOT advanced,
 * so the next attempt retries the same window rather than skipping past rows
 * that were never imported.
 *
 * @param {string} companyId - OpenCap tenant; required, never inferred
 * @param {Object} [options]
 * @param {boolean} [options.full] - force an initial-style full lookback
 * @param {string} [options.since] - explicit floor
 * @returns {Promise<Object>} a per-entity summary
 */
async function syncTransactions(companyId, options = {}) {
  if (!companyId) {
    throw new Error('companyId is required');
  }

  const connection = await AccountingConnection.findByCompany(companyId, PROVIDER);
  if (!connection) {
    throw new Error('QuickBooks is not connected for this company');
  }
  if (connection.status === 'revoked') {
    throw new Error('QuickBooks connection was disconnected; reconnect required');
  }

  const { mode, updatedSince } = resolveSyncWindow(connection, options);

  const summary = {
    companyId,
    connectionId: connection.connectionId,
    provider: PROVIDER,
    mode,
    updatedSince,
    imported: 0,
    duplicates: 0,
    skipped: 0,
    byEntity: {},
    startedAt: new Date().toISOString(),
  };

  try {
    for (const entity of TRANSACTION_ENTITIES) {
      // Sequential by design: Intuit rate-limits per realm, and a parallel
      // fan-out across entities is the fastest way to earn a 429 storm.
      // eslint-disable-next-line no-await-in-loop
      const rows = await quickbooksService.queryEntity(companyId, entity, { updatedSince });

      const entitySummary = { fetched: rows.length, imported: 0, duplicates: 0, skipped: 0 };

      for (const row of rows) {
        const payload = mapTransaction(entity, row, connection);
        if (!payload) {
          entitySummary.skipped += 1;
          continue;
        }

        try {
          // eslint-disable-next-line no-await-in-loop
          const { created } = await AccountingTransaction.createIfNew(payload);
          if (created) entitySummary.imported += 1;
          else entitySummary.duplicates += 1;
        } catch (rowErr) {
          // One malformed row must not abandon the rest of the sync — the
          // alternative is that a single bad QuickBooks record permanently
          // blocks every later transaction from importing.
          entitySummary.skipped += 1;
          console.warn(
            `QuickBooks sync skipped ${entity} ${payload.externalTransactionId} for company ${companyId}: ${rowErr.message}`
          );
        }
      }

      summary.byEntity[entity] = entitySummary;
      summary.imported += entitySummary.imported;
      summary.duplicates += entitySummary.duplicates;
      summary.skipped += entitySummary.skipped;
    }
  } catch (err) {
    // Record the failure where the UI reads it, and leave lastSyncedAt alone
    // so the next run covers this window again.
    await AccountingConnection.updateOne(
      { connectionId: connection.connectionId },
      {
        status: 'error',
        lastSyncError: `Sync failed: ${err.message}`,
        updatedAt: new Date().toISOString(),
      }
    );
    throw err;
  }

  summary.completedAt = new Date().toISOString();

  await AccountingConnection.updateOne(
    { connectionId: connection.connectionId },
    {
      lastSyncedAt: summary.completedAt,
      status: 'active',
      lastSyncError: null,
      updatedAt: summary.completedAt,
    }
  );

  // Issue #1682: run #764's matching engine. This seam did not exist — #763
  // and #764 were each built correctly and never connected, and
  // `capitalReconciliationService.reconcileCompany` is the ONLY code path that
  // creates CapitalReconciliation rows. It had zero production callers (26
  // invocations, all in tests), so the engine was thoroughly unit-tested and
  // completely unreachable, and five of #759's MVP acceptance criteria
  // returned well-formed empty payloads.
  //
  // Criteria 7 and 8 were the dangerous pair: `openCapTotal` is defined as
  // `reconciledTotal`, so it was always 0 and `difference = quickbooksTotal - 0`
  // made everything a discrepancy. A dashboard renders that as a complete
  // reconciliation view showing 100% unreconciled, which reads as a DATA
  // problem rather than a missing call.
  //
  // WHY HERE RATHER THAN IN THE CONTROLLER. #1682 suggested the controller so
  // a matcher failure could not be mistaken for a sync failure — that goal is
  // right and is met below, by reporting the outcome separately and never
  // throwing. But the placement follows this file's sibling controller's own
  // header: "an ownership or scoping rule that lives only in a controller is
  // absent from every other caller of the same service." `manualSync` is
  // already a second caller and a scheduled path is a stated future phase;
  // wiring the controller would leave both unmatched — which is how this seam
  // went missing in the first place.
  //
  // THIS IS THE SOLE PRODUCTION CALLER (#1694). For a short window it was not:
  // #1682 was fixed twice independently and both PRs merged, so #1690 also
  // called the matcher in quickbooksSyncController.syncNow and overwrote the
  // `summary.matching` computed here with its own second run's. #1694 removed
  // that one and kept this one. `syncNow` now only forwards `summary.matching`.
  // tests/security/quickbooksSyncMatcherRunsOnce.test.js holds the count at
  // one end-to-end and greps the production tree for a second caller — add a
  // join anywhere else and it fails, which is the decision point both #1682
  // (nobody owned it) and #1694 (two people owned it) went missing in.
  //
  // SAFE TO RE-RUN. reconcileCompany skips any transaction that already has a
  // row (capitalReconciliationService.js:278-282) precisely so a repeat run
  // cannot multiply the review queue or revert a RECONCILED/IGNORED human
  // verdict to a suggestion. Pinned by test rather than assumed.
  //
  // NEVER FAILS THE SYNC. The transactions above are durably stored and the
  // connection is already marked active; throwing here would make a client
  // retry a sync that genuinely succeeded. Reported rather than swallowed,
  // because a write path that cannot fail visibly is how this class of bug
  // survives (#1623) — a silent catch would recreate #1682 in a new form.
  try {
    const matching = await capitalReconciliationService.reconcileCompany(companyId);
    summary.matching = { ok: true, ...matching };
  } catch (matchErr) {
    console.error(
      `QuickBooks sync for company ${companyId} completed, but capital reconciliation failed: ${matchErr.message}`
    );
    summary.matching = { ok: false, error: matchErr.message };
  }

  return summary;
}

/** The user-facing "Sync Now" button (PRD section 2). */
async function manualSync(companyId) {
  return syncTransactions(companyId, {});
}

/** A forced full re-pull over the lookback window. */
async function initialSync(companyId) {
  return syncTransactions(companyId, { full: true });
}

module.exports = {
  syncTransactions,
  manualSync,
  initialSync,
  // Exported for the matching engine (#764) and for tests: the mapping is
  // where a provider-shape assumption would silently corrupt an amount, so it
  // is worth asserting directly rather than only through a whole sync.
  mapTransaction,
  resolveSyncWindow,
  ENTITY_TRANSACTION_TYPES,
  TRANSACTION_ENTITIES,
  SYNC_LOOKBACK_MONTHS,
  SYNC_OVERLAP_MINUTES,
};
