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
    const existing = await this.findByExternalId(
      data.externalTransactionId,
      data.connectionId
    );
    if (existing) {
      return { created: false, transaction: existing };
    }
    const transaction = await this.create(data);
    return { created: true, transaction };
  },

  /**
   * List a company's imported transactions.
   * companyId is required — a falsy value returns nothing rather than
   * querying unscoped, which is the cross-tenant leak pattern fixed across
   * #832/#834/#845-858.
   */
  async findByCompany(companyId, filter = {}) {
    if (!companyId) return [];
    return baseModel.find.call(baseModel, { companyId, ...filter });
  },

  /** Transactions belonging to one connection, for a given company. */
  async findByConnection(connectionId, companyId) {
    if (!connectionId || !companyId) return [];
    return baseModel.find.call(baseModel, { connectionId, companyId });
  },
};

module.exports = AccountingTransaction;
