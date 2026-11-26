/**
 * QuickBooks Sync Service Unit Tests
 * Issue #763 (epic #759): initial, incremental and manual transaction sync
 *
 * The issue's required tests: initial sync, incremental sync, duplicate
 * prevention, retry-on-failure. Plus the acceptance criteria:
 *   - initial sync imports transactions with no duplicates
 *   - re-running sync does not create duplicate rows
 *   - incremental sync only pulls new/changed transactions
 *   - sync failure surfaces a clear status the UI can show ("Sync failed")
 *
 * Duplicate prevention is exercised through a STATEFUL fake of
 * AccountingTransaction.createIfNew that actually remembers what it stored,
 * rather than a mock asserted on call count. A mock that always reports
 * `created: true` would let a genuinely duplicating sync pass, which is the
 * failure mode the acceptance criterion exists to catch.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/quickbooksService');
jest.mock('../../../models/AccountingConnection');
jest.mock('../../../models/AccountingTransaction');

const quickbooksService = require('../../../services/quickbooksService');
const AccountingConnection = require('../../../models/AccountingConnection');
const AccountingTransaction = require('../../../models/AccountingTransaction');
const syncService = require('../../../services/quickbooksSyncService');

const COMPANY = 'COMP-OWN';
const CONNECTION_ID = 'conn-1';

const connection = (over = {}) => ({
  connectionId: CONNECTION_ID,
  companyId: COMPANY,
  provider: 'quickbooks',
  externalCompanyId: 'realm-1',
  status: 'active',
  lastSyncedAt: null,
  ...over,
});

const deposit = (id, amount = 500000, over = {}) => ({
  Id: id,
  TxnDate: '2026-03-01',
  TotalAmt: amount,
  PrivateNote: 'Series A wire',
  DepositToAccountRef: { name: 'Mercury Checking' },
  Line: [{ DepositLineDetail: { Entity: { name: 'Acme Ventures' } } }],
  ...over,
});

const payment = (id, amount = 25000) => ({
  Id: id,
  TxnDate: '2026-03-02',
  TotalAmt: amount,
  CustomerRef: { name: 'Beta Capital' },
});

const journalEntry = (id, debit = 100000) => ({
  Id: id,
  TxnDate: '2026-03-03',
  Line: [
    { Amount: debit, JournalEntryLineDetail: { PostingType: 'Debit', AccountRef: { name: 'Cash' } } },
    { Amount: debit, JournalEntryLineDetail: { PostingType: 'Credit', AccountRef: { name: 'SAFE Liability' } } },
  ],
});

/**
 * A stateful store standing in for accounting_transactions, keyed the way the
 * real model keys it: (externalTransactionId, connectionId).
 */
function installTransactionStore() {
  const store = new Map();
  AccountingTransaction.createIfNew.mockImplementation(async (data) => {
    const key = `${data.connectionId}::${data.externalTransactionId}`;
    if (store.has(key)) {
      return { created: false, transaction: store.get(key) };
    }
    const row = { ...data, transactionId: `atxn-${store.size + 1}` };
    store.set(key, row);
    return { created: true, transaction: row };
  });
  return store;
}

/** Return rows for the named entity only; everything else is empty. */
function respondWith(map) {
  quickbooksService.queryEntity.mockImplementation(async (_companyId, entity) => map[entity] || []);
}

describe('quickbooksSyncService', () => {
  let store;

  beforeEach(() => {
    jest.clearAllMocks();
    store = installTransactionStore();
    AccountingConnection.findByCompany.mockResolvedValue(connection());
    AccountingConnection.updateOne.mockResolvedValue({});
    quickbooksService.queryEntity.mockResolvedValue([]);
    // The real module's constant, so the test does not hardcode a duplicate.
    quickbooksService.SUPPORTED_ENTITIES = {
      Deposit: 'TxnDate', Payment: 'TxnDate', JournalEntry: 'TxnDate',
      Account: 'MetaData.LastUpdatedTime', Vendor: 'MetaData.LastUpdatedTime',
      Customer: 'MetaData.LastUpdatedTime',
    };
  });

  describe('initial sync', () => {
    it('imports transactions from all three transaction entities', async () => {
      respondWith({
        Deposit: [deposit('d1'), deposit('d2', 750000)],
        Payment: [payment('p1')],
        JournalEntry: [journalEntry('j1')],
      });

      const summary = await syncService.syncTransactions(COMPANY);

      expect(summary.mode).toBe('initial');
      expect(summary.imported).toBe(4);
      expect(summary.duplicates).toBe(0);
      expect(store.size).toBe(4);
    });

    it('uses a bounded lookback rather than all of history', async () => {
      await syncService.syncTransactions(COMPANY);

      const floor = new Date(quickbooksService.queryEntity.mock.calls[0][2].updatedSince);
      const monthsBack = (Date.now() - floor.getTime()) / (1000 * 60 * 60 * 24 * 30);
      expect(monthsBack).toBeGreaterThan(syncService.SYNC_LOOKBACK_MONTHS - 2);
      expect(monthsBack).toBeLessThan(syncService.SYNC_LOOKBACK_MONTHS + 2);
    });

    it('does NOT import reference entities as transactions', async () => {
      respondWith({ Account: [{ Id: 'a1' }], Vendor: [{ Id: 'v1' }], Customer: [{ Id: 'c1' }] });

      const summary = await syncService.syncTransactions(COMPANY);

      expect(summary.imported).toBe(0);
      const queried = quickbooksService.queryEntity.mock.calls.map((c) => c[1]);
      expect(queried).toEqual(['Deposit', 'Payment', 'JournalEntry']);
    });

    it('advances lastSyncedAt and returns the connection to active', async () => {
      respondWith({ Deposit: [deposit('d1')] });

      await syncService.syncTransactions(COMPANY);

      const [query, update] = AccountingConnection.updateOne.mock.calls[0];
      expect(query).toEqual({ connectionId: CONNECTION_ID });
      expect(update.status).toBe('active');
      expect(update.lastSyncError).toBeNull();
      expect(new Date(update.lastSyncedAt).getTime()).toBeLessThanOrEqual(Date.now());
    });
  });

  describe('incremental sync', () => {
    it('starts from lastSyncedAt rather than the full lookback', async () => {
      const lastSyncedAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      AccountingConnection.findByCompany.mockResolvedValue(connection({ lastSyncedAt }));

      const summary = await syncService.syncTransactions(COMPANY);

      expect(summary.mode).toBe('incremental');
      const floor = new Date(summary.updatedSince).getTime();
      expect(floor).toBeLessThanOrEqual(new Date(lastSyncedAt).getTime());
      // Within the overlap window of lastSyncedAt, not months earlier.
      expect(new Date(lastSyncedAt).getTime() - floor)
        .toBe(syncService.SYNC_OVERLAP_MINUTES * 60 * 1000);
    });

    it('passes the floor to every entity query so only changed rows come back', async () => {
      const lastSyncedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      AccountingConnection.findByCompany.mockResolvedValue(connection({ lastSyncedAt }));

      await syncService.syncTransactions(COMPANY);

      for (const call of quickbooksService.queryEntity.mock.calls) {
        expect(call[2].updatedSince).toBeTruthy();
        expect(new Date(call[2].updatedSince).getTime()).toBeGreaterThan(Date.now() - 7 * 24 * 60 * 60 * 1000);
      }
    });

    it('overlaps deliberately, so a boundary transaction is not lost forever', async () => {
      const lastSyncedAt = new Date('2026-03-01T12:00:00Z').toISOString();
      AccountingConnection.findByCompany.mockResolvedValue(connection({ lastSyncedAt }));

      const summary = await syncService.syncTransactions(COMPANY);

      // Strictly before lastSyncedAt: an exact floor would silently drop a
      // transaction dated at the boundary, which no later sync would recover.
      expect(new Date(summary.updatedSince).getTime()).toBeLessThan(new Date(lastSyncedAt).getTime());
    });

    it('a forced full sync ignores lastSyncedAt', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(
        connection({ lastSyncedAt: new Date().toISOString() })
      );

      const summary = await syncService.syncTransactions(COMPANY, { full: true });

      expect(summary.mode).toBe('initial');
    });

    it('an explicit since wins and reports manual mode', async () => {
      const summary = await syncService.syncTransactions(COMPANY, { since: '2025-01-01' });

      expect(summary.mode).toBe('manual');
      expect(summary.updatedSince).toBe(new Date('2025-01-01').toISOString());
    });
  });

  describe('duplicate prevention (acceptance criterion)', () => {
    it('re-running a sync creates no new rows', async () => {
      respondWith({ Deposit: [deposit('d1'), deposit('d2')], Payment: [payment('p1')] });

      const first = await syncService.syncTransactions(COMPANY);
      expect(first.imported).toBe(3);
      expect(store.size).toBe(3);

      const second = await syncService.syncTransactions(COMPANY);

      expect(second.imported).toBe(0);
      expect(second.duplicates).toBe(3);
      // The real assertion: the store did not grow.
      expect(store.size).toBe(3);
    });

    it('the deliberate overlap re-reads rows without duplicating them', async () => {
      respondWith({ Deposit: [deposit('d1')] });
      await syncService.syncTransactions(COMPANY);

      AccountingConnection.findByCompany.mockResolvedValue(
        connection({ lastSyncedAt: new Date().toISOString() })
      );
      const second = await syncService.syncTransactions(COMPANY);

      expect(second.mode).toBe('incremental');
      expect(second.duplicates).toBe(1);
      expect(store.size).toBe(1);
    });

    it('dedupes on (externalTransactionId, connectionId), not amount or date', async () => {
      // Same provider id, different amount — still the same transaction.
      respondWith({ Deposit: [deposit('d1', 500000)] });
      await syncService.syncTransactions(COMPANY);

      respondWith({ Deposit: [deposit('d1', 999999)] });
      const second = await syncService.syncTransactions(COMPANY);

      expect(second.duplicates).toBe(1);
      expect(store.size).toBe(1);
    });

    it('the same provider id under a different connection is NOT a duplicate', async () => {
      respondWith({ Deposit: [deposit('d1')] });
      await syncService.syncTransactions(COMPANY);

      AccountingConnection.findByCompany.mockResolvedValue(
        connection({ connectionId: 'conn-2', companyId: 'COMP-OTHER' })
      );
      const second = await syncService.syncTransactions('COMP-OTHER');

      expect(second.imported).toBe(1);
      expect(store.size).toBe(2);
    });
  });

  describe('failure handling (acceptance criterion)', () => {
    it('records a clear status the UI can show, and rethrows', async () => {
      quickbooksService.queryEntity.mockRejectedValue(new Error('QuickBooks API rate limit exceeded'));

      await expect(syncService.syncTransactions(COMPANY)).rejects.toThrow(/rate limit/);

      const [query, update] = AccountingConnection.updateOne.mock.calls[0];
      expect(query).toEqual({ connectionId: CONNECTION_ID });
      expect(update.status).toBe('error');
      expect(update.lastSyncError).toMatch(/^Sync failed: /);
    });

    it('does NOT advance lastSyncedAt on failure, so the window is retried', async () => {
      quickbooksService.queryEntity.mockRejectedValue(new Error('upstream down'));

      await expect(syncService.syncTransactions(COMPANY)).rejects.toThrow();

      const [, update] = AccountingConnection.updateOne.mock.calls[0];
      expect(update).not.toHaveProperty('lastSyncedAt');
    });

    it('one malformed row does not abandon the rest of the sync', async () => {
      respondWith({ Deposit: [deposit('d1'), deposit('d2'), deposit('d3')] });
      AccountingTransaction.createIfNew
        .mockImplementationOnce(async () => ({ created: true, transaction: {} }))
        .mockImplementationOnce(async () => { throw new Error('validation failed'); })
        .mockImplementationOnce(async () => ({ created: true, transaction: {} }));

      const summary = await syncService.syncTransactions(COMPANY);

      expect(summary.imported).toBe(2);
      expect(summary.skipped).toBe(1);
      // The sync completed, so the connection was still marked healthy.
      const [, update] = AccountingConnection.updateOne.mock.calls[0];
      expect(update.status).toBe('active');
    });

    it('skips a row with no resolvable amount rather than importing a zero', async () => {
      respondWith({ Deposit: [deposit('d1', Number.NaN, { TotalAmt: 'not-a-number' })] });

      const summary = await syncService.syncTransactions(COMPANY);

      expect(summary.imported).toBe(0);
      expect(summary.skipped).toBe(1);
    });

    it('skips a row with no id', async () => {
      respondWith({ Deposit: [{ TxnDate: '2026-03-01', TotalAmt: 1000 }] });

      const summary = await syncService.syncTransactions(COMPANY);

      expect(summary.skipped).toBe(1);
    });

    it('skips a row with no date', async () => {
      respondWith({ Deposit: [{ Id: 'd1', TotalAmt: 1000 }] });

      const summary = await syncService.syncTransactions(COMPANY);

      expect(summary.skipped).toBe(1);
    });
  });

  describe('connection preconditions', () => {
    it('refuses with no companyId', async () => {
      await expect(syncService.syncTransactions(undefined)).rejects.toThrow(/companyId is required/);
      expect(AccountingConnection.findByCompany).not.toHaveBeenCalled();
    });

    it('resolves the connection through the company-scoped lookup', async () => {
      await syncService.syncTransactions(COMPANY);

      expect(AccountingConnection.findByCompany).toHaveBeenCalledWith(COMPANY, 'quickbooks');
    });

    it('refuses when not connected', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(null);

      await expect(syncService.syncTransactions(COMPANY)).rejects.toThrow(/not connected/);
      expect(quickbooksService.queryEntity).not.toHaveBeenCalled();
    });

    it('refuses a revoked connection', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(connection({ status: 'revoked' }));

      await expect(syncService.syncTransactions(COMPANY)).rejects.toThrow(/disconnected/);
      expect(quickbooksService.queryEntity).not.toHaveBeenCalled();
    });

    it('stamps every row with the connection company, not an argument', async () => {
      respondWith({ Deposit: [deposit('d1')] });

      await syncService.syncTransactions(COMPANY);

      const stored = [...store.values()][0];
      expect(stored.companyId).toBe(COMPANY);
      expect(stored.connectionId).toBe(CONNECTION_ID);
      expect(stored.provider).toBe('quickbooks');
    });
  });

  describe('mapTransaction', () => {
    it('maps a deposit with counterparty, account and memo', () => {
      const row = syncService.mapTransaction('Deposit', deposit('d1'), connection());

      expect(row).toMatchObject({
        transactionType: 'deposit',
        externalTransactionId: 'd1',
        amount: 500000,
        counterparty: 'Acme Ventures',
        account: 'Mercury Checking',
        description: 'Series A wire',
        currency: 'USD',
      });
    });

    it('maps a payment using the customer as counterparty', () => {
      const row = syncService.mapTransaction('Payment', payment('p1'), connection());

      expect(row).toMatchObject({
        transactionType: 'payment',
        amount: 25000,
        counterparty: 'Beta Capital',
      });
    });

    it('sums only the DEBIT lines of a journal entry', () => {
      // Both sides are 100000; summing both would give 200000, summing a
      // balanced entry naively would give 0.
      const row = syncService.mapTransaction('JournalEntry', journalEntry('j1', 100000), connection());

      expect(row.transactionType).toBe('journal_entry');
      expect(row.amount).toBe(100000);
      expect(row.account).toBe('Cash');
    });

    it('keeps the raw provider payload for a later matching change', () => {
      const original = deposit('d1');
      const row = syncService.mapTransaction('Deposit', original, connection());

      expect(row.rawMetadata).toEqual({ entity: 'Deposit', row: original });
    });

    it('honours a non-USD currency', () => {
      const row = syncService.mapTransaction(
        'Deposit', deposit('d1', 1000, { CurrencyRef: { value: 'GBP' } }), connection()
      );

      expect(row.currency).toBe('GBP');
    });

    it('returns null for an unmapped entity rather than guessing a type', () => {
      expect(syncService.mapTransaction('Account', { Id: 'a1' }, connection())).toBeNull();
    });

    it('preserves a negative amount, so outflows stay outflows', () => {
      const row = syncService.mapTransaction('Deposit', deposit('d1', -5000), connection());

      expect(row.amount).toBe(-5000);
    });
  });

  describe('resolveSyncWindow', () => {
    it('reports initial with no lastSyncedAt', () => {
      expect(syncService.resolveSyncWindow(connection()).mode).toBe('initial');
    });

    it('reports incremental with a lastSyncedAt', () => {
      const w = syncService.resolveSyncWindow(connection({ lastSyncedAt: new Date().toISOString() }));
      expect(w.mode).toBe('incremental');
    });

    it('reports manual for an explicit since', () => {
      expect(syncService.resolveSyncWindow(connection(), { since: '2026-01-01' }).mode).toBe('manual');
    });
  });

  describe('manualSync and initialSync', () => {
    it('manualSync is incremental when the connection has synced before', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(
        connection({ lastSyncedAt: new Date().toISOString() })
      );

      await expect(syncService.manualSync(COMPANY)).resolves.toMatchObject({ mode: 'incremental' });
    });

    it('manualSync falls back to initial on a never-synced connection', async () => {
      await expect(syncService.manualSync(COMPANY)).resolves.toMatchObject({ mode: 'initial' });
    });

    it('initialSync forces a full lookback even when already synced', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(
        connection({ lastSyncedAt: new Date().toISOString() })
      );

      await expect(syncService.initialSync(COMPANY)).resolves.toMatchObject({ mode: 'initial' });
    });
  });
});
