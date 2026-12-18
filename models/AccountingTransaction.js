/**
 * AccountingTransaction Model
 * Issue #761 (epic #759): QuickBooks Integration + Capital Reconciliation
 * Spec: docs/prd/QUICKBOOKS_INTEGRATION_PRD.md section 7
 *
 * A financial transaction imported from an accounting provider. These rows
 * are a read-only mirror of the provider's ledger — OpenCap owns the capital
 * and ownership graph, QuickBooks owns the accounting ledger, and nothing
 * here is ever written back to the provider.
 *
 * Tenancy is `companyId`, not the PRD's `organization_id`: see the note in
 * AccountingConnection.js.
 */

const { createModel } = require('./base/ZeroDBModel');
const { v4: uuidv4 } = require('uuid');

/**
 * Issue #1304: in-process serialisation of `createIfNew` per
 * (connectionId, externalTransactionId).
 *
 * `createIfNew` was check-then-act: find, then create. Two concurrent syncs
 * both completed the find before either ran the create, both saw nothing, and
 * both inserted — two `accounting_transactions` rows for one real QuickBooks
 * transaction, double-counting real money in Capital Reconciliation. Reachable
 * without anything exotic: `syncNow` has no in-flight flag, and
 * quickbooksSyncService deliberately overlaps incremental windows so the same
 * external id is re-fetched across runs by design.
 *
 * Why a promise chain and not a uniqueness constraint: there is none available.
 * ZeroDB exposes no unique index and no atomic upsert; the schema's
 * `unique: true` sits on `transactionId`, which `create` generates as a fresh
 * uuid every call, so it is unique by construction and constrains nothing about
 * the real key. `ZeroDBModel.createWithUniquenessCheck` is the identical
 * find-then-create pattern one layer down, so routing through it would move the
 * race rather than close it.
 *
 * What this is and is not: it makes the check-and-insert atomic WITHIN one
 * Node process, which is where the reported race lives (a double-clicked "Sync
 * now", or a manual sync overlapping a scheduled one, in the same server). It
 * does NOT coordinate across processes or instances — nothing available at this
 * storage layer can, and claiming otherwise in a comment is the #1002/#1333
 * trap where a protection is asserted but not implemented. For the
 * cross-instance case the durable answer is a sync-in-progress flag on the
 * AccountingConnection row (the issue's third suggestion), which belongs with
 * the sync controller rather than here.
 *
 * The map is keyed by connection AND external id, so unrelated transactions
 * still import concurrently — serialising a whole sync would turn a
 * correctness fix into a throughput regression. Entries are deleted when their
 * chain settles, so the map cannot grow without bound across a long-lived
 * process.
 */
const inFlightCreates = new Map();

/**
 * Issue #1304: the original find-then-create body, unchanged in behaviour.
 *
 * Extracted so `createIfNew` can wrap it in the per-key chain without the
 * serialisation logic and the domain logic tangling. Safe to run unguarded only
 * because every caller reaching it is already serialised by key, or has no key
 * to serialise on (in which case `create` will reject it on validation).
 *
 * A module-private function rather than a method, so it cannot be reached from
 * outside this file and accidentally bypass the lock.
 *
 * @param {Object} model - the AccountingTransaction model (for `this` methods)
 * @param {Object} data - the transaction payload
 * @returns {{created: boolean, transaction: Object}}
 */
async function findThenCreate(model, data) {
  const existing = await model.findByExternalId(
    data && data.externalTransactionId,
    data && data.connectionId
  );
  if (existing) {
    return { created: false, transaction: existing };
  }
  const transaction = await model.create(data);
  return { created: true, transaction };
}

const VALID_PROVIDERS = ['quickbooks', 'xero'];

/**
 * Transaction kinds worth importing for reconciliation (PRD section 2).
 * `other` is a deliberate catch-all: the provider can return types we have
 * not enumerated, and dropping those silently would make the QuickBooks-side
 * capital total in the dashboard wrong.
 */
const VALID_TRANSACTION_TYPES = [
  'deposit',
  'payment',
  'journal_entry',
  'transfer',
  'invoice',
  'expense',
  'other',
];

const validators = {
  isValidProvider: (p) => VALID_PROVIDERS.includes(p),
  isValidTransactionType: (t) => VALID_TRANSACTION_TYPES.includes(t),
  isValidAmount: (a) => typeof a === 'number' && Number.isFinite(a),
};

const accountingTransactionSchema = {
  transactionId: { type: 'string', required: true, unique: true },
  companyId: { type: 'string', required: true },
  connectionId: { type: 'string', required: true },
  provider: { type: 'string', required: true, enum: VALID_PROVIDERS },
  // The provider's own id. Unique per connection, which is what makes
  // re-syncing idempotent (see createIfNew).
  externalTransactionId: { type: 'string', required: true },
  transactionType: { type: 'string', required: true, enum: VALID_TRANSACTION_TYPES },
  transactionDate: { type: 'date', required: true },
  // Signed: deposits positive, outflows negative. Distributions to investors
  // are real reconciliation targets, so the sign has to survive import.
  amount: { type: 'number', required: true },
  currency: { type: 'string', default: 'USD' },
  // Who the money came from or went to — the strongest matching signal
  // after amount (PRD section 3).
  counterparty: { type: 'string' },
  description: { type: 'string' },
  account: { type: 'string' },
  // Untouched provider payload, so a later matching-engine change can use
  // fields we did not think to map without re-syncing everything.
  rawMetadata: { type: 'object' },
  createdAt: { type: 'date' },
  updatedAt: { type: 'date' },
};

const baseModel = createModel('accounting_transactions', accountingTransactionSchema);

const AccountingTransaction = {
  ...baseModel,
  tableName: 'accounting_transactions',
  schema: accountingTransactionSchema,
  validators,
  VALID_PROVIDERS,
  VALID_TRANSACTION_TYPES,

  async create(data) {
    if (!data || !data.companyId) {
      throw new Error('companyId is required');
    }
    if (!data.connectionId) {
      throw new Error('connectionId is required');
    }
    if (!data.externalTransactionId) {
      throw new Error('externalTransactionId is required');
    }
    if (!validators.isValidProvider(data.provider)) {
      throw new Error(`Invalid provider. Must be one of: ${VALID_PROVIDERS.join(', ')}`);
    }
    if (!validators.isValidTransactionType(data.transactionType)) {
      throw new Error(
        `Invalid transactionType. Must be one of: ${VALID_TRANSACTION_TYPES.join(', ')}`
      );
    }
    if (!validators.isValidAmount(data.amount)) {
      throw new Error('amount must be a finite number');
    }
    if (!data.transactionDate) {
      throw new Error('transactionDate is required');
    }

    const now = new Date().toISOString();
    return baseModel.create.call(baseModel, {
      ...data,
      transactionId: data.transactionId || `atxn-${uuidv4()}`,
      currency: data.currency || 'USD',
      createdAt: data.createdAt || now,
      updatedAt: now,
    });
  },

  /**
   * Find an already-imported transaction by the provider's id.
   * Scoped to the connection, because two companies can legitimately hold
   * the same provider-side id from different QuickBooks realms.
   */
  async findByExternalId(externalTransactionId, connectionId) {
    if (!externalTransactionId || !connectionId) return null;
    return baseModel.findOne.call(baseModel, { externalTransactionId, connectionId });
  },

  /**
   * Insert a transaction unless this connection already has one with the
   * same provider-side id.
   *
   * This is what makes sync idempotent — initial, incremental and manual
   * syncs overlap by design, and the PRD requires storing external ids
   * specifically to prevent duplicate imports. Returns the existing row with
   * `created: false` rather than throwing, so a caller can sync a page of
   * transactions without special-casing the overlap.
   *
   * @returns {{created: boolean, transaction: Object}}
   */
  async createIfNew(data) {
    // Issue #1304: serialise the check-and-insert per (connection, external id)
    // so two concurrent syncs cannot both pass the existence check. Without a
    // key we cannot serialise anything meaningful, so fall through and let
    // `create` raise its own validation error rather than inventing one here.
    const key = data && data.connectionId && data.externalTransactionId
      ? `${data.connectionId}::${data.externalTransactionId}`
      : null;

    if (!key) {
      return findThenCreate(this, data);
    }

    // Chain onto any in-flight attempt for the SAME key. The predecessor's
    // result is irrelevant — `.catch` swallows it so one caller's validation
    // failure does not reject an unrelated queued caller — what matters is that
    // our find starts only after theirs has finished inserting.
    const previous = inFlightCreates.get(key) || Promise.resolve();
    const attempt = previous
      .catch(() => {})
      .then(() => findThenCreate(this, data));

    inFlightCreates.set(key, attempt);

    try {
      return await attempt;
    } finally {
      // Only the last chained attempt clears the entry, so a queue that is
      // still draining keeps its lock.
      if (inFlightCreates.get(key) === attempt) {
        inFlightCreates.delete(key);
      }
    }
  },

  /**
   * List a company's imported transactions.
   * companyId is required — a falsy value returns nothing rather than
   * querying unscoped, which is the cross-tenant leak pattern fixed across
   * #832/#834/#845-858.
   *
   * Issue #1683 follow-up: `limit`/`skip` are PAGINATION, not filter fields —
   * `baseModel.find(query, options)` is a two-argument call, and this used to
   * forward its second argument as part of the single `query` object instead
   * (`baseModel.find.call(baseModel, { companyId, ...filter })`). A caller
   * passing `{ limit: 200 }` (accountingTransactionController.listTransactions
   * does, for every real request) therefore asked ZeroDB to match rows whose
   * `limit` FIELD equals 200 — no real row has one — which silently returned
   * zero rows instead of the first 200. Confirmed live: a company with 133
   * real synced transactions and a real QuickBooks connection rendered "No
   * transactions imported yet" on the Capital Reconciliation page, even
   * though the summary cards right above it (a different code path) showed
   * real totals.
   *
   * `limit`/`skip` are pulled out here and forwarded as `options`; everything
   * else in the caller's object is still merged into the filter exactly as
   * before (a real filter field like `transactionType` must keep working).
   */
  async findByCompany(companyId, filter = {}) {
    if (!companyId) return [];
    const { limit, skip, ...rest } = filter;
    const options = {};
    if (limit !== undefined) options.limit = limit;
    if (skip !== undefined) options.skip = skip;
    return baseModel.find.call(baseModel, { companyId, ...rest }, options);
  },

  /** Transactions belonging to one connection, for a given company. */
  async findByConnection(connectionId, companyId) {
    if (!connectionId || !companyId) return [];
    return baseModel.find.call(baseModel, { connectionId, companyId });
  },
};

module.exports = AccountingTransaction;
