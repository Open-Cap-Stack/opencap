/**
 * Issue #1304 — AccountingTransaction.createIfNew is check-then-act, so two
 * concurrent QuickBooks syncs double-import the same transaction.
 *
 *     const existing = await this.findByExternalId(extId, connId);  // CHECK
 *     if (existing) return { created: false, transaction: existing };
 *     const transaction = await this.create(data);                  // ACT
 *
 * Two calls with the same (externalTransactionId, connectionId) both run the
 * find before either runs the create, both see nothing, and both insert —
 * producing two `accounting_transactions` rows for one real QuickBooks
 * transaction. That double-counts real money in the Capital Reconciliation
 * dashboard, which is the opposite of the idempotency this function's own
 * docblock promises.
 *
 * Reachable, not theoretical, per the issue: `syncNow` has no lock or in-flight
 * flag, and `quickbooksSyncService` deliberately overlaps incremental sync
 * windows ("WHY INCREMENTAL OVERLAPS ON PURPOSE") so the same external id is
 * re-fetched across runs by design. That design is sound only if createIfNew is
 * atomic.
 *
 * ## On the issue's verification note
 *
 * The issue says "reproducing a race deterministically in a request-response
 * unit test is unreliable by nature". That is true of a test that merely fires
 * two promises and hopes for an unlucky interleaving. It is not true if the
 * STORE yields at the await points, which is what ZeroDB actually does over
 * HTTP: every find and every insert is a network round trip. Awaiting a
 * resolved promise inside the mocked store makes the interleaving deterministic
 * rather than probabilistic, so these tests fail 100% of the time against the
 * old code — the same harness that reproduced #1261, #1289, #1334 and #1264.
 *
 * ## Why no uniqueness primitive helps
 *
 *   - The schema marks only `transactionId` unique, and `create` generates that
 *     as a fresh `atxn-<uuid>` on every call, so it is unique by construction
 *     and enforces nothing about the real key.
 *   - `ZeroDBModel.createWithUniquenessCheck` is the IDENTICAL find-then-create
 *     pattern one layer down (verified), so routing through it would move the
 *     race, not close it.
 *   - ZeroDB exposes no unique index and no atomic upsert.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  initialize: jest.fn(),
  isInitialized: jest.fn().mockReturnValue(true),
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  deleteRowById: jest.fn(),
  createTable: jest.fn(),
  client: { put: jest.fn(), get: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project'
}));

const zerodbService = require('../../../services/zerodbService');
const AccountingTransaction = require('../../../models/AccountingTransaction');

const CONNECTION = 'conn-1304';
const COMPANY = 'COMP-1304';
const EXTERNAL_ID = 'qb-txn-55123';

/**
 * A store with ZeroDB's real semantics: every read and every write is a network
 * round trip, so both yield to the microtask queue. That makes two in-flight
 * callers genuinely interleave rather than run to completion in turn.
 */
function installStore() {
  const rows = [];
  let n = 0;

  zerodbService.queryTable.mockImplementation(async (_table, { filter = {} } = {}) => {
    await Promise.resolve();
    const matched = rows.filter((r) =>
      Object.entries(filter).every(([k, v]) => r.row_data[k] === v));
    return {
      data: matched.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } })),
      total: matched.length
    };
  });

  zerodbService.insertRow.mockImplementation(async (_table, doc) => {
    await Promise.resolve();
    const row_id = `row-${++n}`;
    rows.push({ row_id, row_data: { ...doc } });
    return { data: [{ row_id, row_data: { ...doc } }] };
  });

  return {
    all: () => rows.map((r) => ({ ...r.row_data })),
    countFor: (extId) => rows.filter((r) => r.row_data.externalTransactionId === extId).length
  };
}

// `create` requires companyId, connectionId, externalTransactionId, a valid
// provider, a valid transactionType, a finite amount and a transactionDate.
const txn = (overrides = {}) => ({
  companyId: COMPANY,
  connectionId: CONNECTION,
  externalTransactionId: EXTERNAL_ID,
  provider: 'quickbooks',
  transactionType: 'deposit',
  amount: 250000,
  transactionDate: '2026-11-20',
  description: 'RSCM wire',
  ...overrides
});

describe('Issue #1304: createIfNew must not double-import under concurrency', () => {
  let store;

  beforeEach(() => {
    jest.clearAllMocks();
    store = installStore();
  });

  it('inserts ONE row when two concurrent syncs import the same transaction', async () => {
    // The reported bug. Pre-fix both calls report created:true and two rows
    // exist for one real QuickBooks transaction.
    const results = await Promise.all([
      AccountingTransaction.createIfNew(txn()),
      AccountingTransaction.createIfNew(txn())
    ]);

    expect(store.countFor(EXTERNAL_ID)).toBe(1);

    // Exactly one caller may claim it created the row; the other must be told
    // it already existed, so a caller counting imports stays correct.
    const createdFlags = results.map((r) => r.created);
    expect(createdFlags.filter(Boolean)).toHaveLength(1);
  });

  it('returns the SAME stored row to both callers', async () => {
    const results = await Promise.all([
      AccountingTransaction.createIfNew(txn()),
      AccountingTransaction.createIfNew(txn())
    ]);

    // Both callers must end up pointing at one row — a caller handed a
    // transaction that is not the one in the table would reconcile against a
    // record nobody else can see.
    const ids = results.map((r) => r.transaction.transactionId);
    expect(new Set(ids).size).toBe(1);
    expect(results.every((r) => r.transaction)).toBe(true);
  });

  it('holds for five concurrent syncs — still one row', async () => {
    // A double-clicked "Sync now" plus a scheduled background sync is the
    // realistic case; five proves it is not a two-caller coincidence.
    const results = await Promise.all(
      Array.from({ length: 5 }, () => AccountingTransaction.createIfNew(txn()))
    );

    expect(store.countFor(EXTERNAL_ID)).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
  });

  it('does not conflate different external ids on the same connection', async () => {
    // The guard must key on the external id, not merely serialise everything.
    await Promise.all([
      AccountingTransaction.createIfNew(txn({ externalTransactionId: 'qb-a' })),
      AccountingTransaction.createIfNew(txn({ externalTransactionId: 'qb-b' }))
    ]);

    expect(store.countFor('qb-a')).toBe(1);
    expect(store.countFor('qb-b')).toBe(1);
    expect(store.all()).toHaveLength(2);
  });

  it('does not conflate the same external id across different connections', async () => {
    // Two companies can legitimately hold the same provider-side id from
    // different QuickBooks realms — findByExternalId is connection-scoped for
    // exactly this reason, and the fix must preserve it.
    await Promise.all([
      AccountingTransaction.createIfNew(txn({ connectionId: 'conn-A' })),
      AccountingTransaction.createIfNew(txn({ connectionId: 'conn-B' }))
    ]);

    expect(store.all()).toHaveLength(2);
    expect(store.all().map((r) => r.connectionId).sort()).toEqual(['conn-A', 'conn-B']);
  });

  // --- Regression guards: the normal paths must be untouched ---

  it('still creates a transaction that genuinely is new', async () => {
    const result = await AccountingTransaction.createIfNew(txn());

    expect(result.created).toBe(true);
    expect(result.transaction.externalTransactionId).toBe(EXTERNAL_ID);
    expect(result.transaction.amount).toBe(250000);
    expect(store.all()).toHaveLength(1);
  });

  it('still reports created:false for a sequential re-sync', async () => {
    // The overlap the sync service relies on, sequentially — the case that
    // already worked and must keep working.
    const first = await AccountingTransaction.createIfNew(txn());
    const second = await AccountingTransaction.createIfNew(txn());

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.transaction.transactionId).toBe(first.transaction.transactionId);
    expect(store.all()).toHaveLength(1);
  });

  it('still generates a transactionId when the caller supplies none', async () => {
    const { transaction } = await AccountingTransaction.createIfNew(txn());
    expect(transaction.transactionId).toMatch(/^atxn-/);
  });

  it('still defaults the currency', async () => {
    const { transaction } = await AccountingTransaction.createIfNew(txn());
    expect(transaction.currency).toBe('USD');
  });

  it('still rejects a non-finite amount', async () => {
    await expect(AccountingTransaction.createIfNew(txn({ amount: 'not a number' })))
      .rejects.toThrow(/amount/i);
    expect(store.all()).toHaveLength(0);
  });

  it('still requires a transactionDate', async () => {
    const bad = txn();
    delete bad.transactionDate;
    await expect(AccountingTransaction.createIfNew(bad)).rejects.toThrow(/transactionDate/i);
    expect(store.all()).toHaveLength(0);
  });
});
