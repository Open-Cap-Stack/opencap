/**
 * QuickBooks integration data model (#761, epic #759)
 * Spec: docs/prd/QUICKBOOKS_INTEGRATION_PRD.md section 7
 *
 * Covers the three tables and the two properties the issue calls out as
 * acceptance criteria: tenant isolation (company A cannot read company B's
 * rows) and dedup on the provider's transaction id so re-syncing does not
 * import the same transaction twice.
 */

process.env.ENCRYPTION_KEY =
  process.env.ENCRYPTION_KEY || 'a'.repeat(64); // 32 bytes hex, test-only

const zerodbService = require('../../../services/zerodbService');

jest.mock('../../../services/zerodbService');

const AccountingConnection = require('../../../models/AccountingConnection');
const AccountingTransaction = require('../../../models/AccountingTransaction');
const CapitalReconciliation = require('../../../models/CapitalReconciliation');
const { decrypt } = require('../../../utils/tokenEncryption');

/** Mimic ZeroDB's insert envelope so model create() unwraps as in production. */
const insertEcho = (table, doc) => ({
  data: [{ row_id: 'row-' + Math.random().toString(16).slice(2), row_data: doc }],
});

describe('QuickBooks data model (#761)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    zerodbService.insertRow = jest.fn(insertEcho);
    zerodbService.queryTable = jest.fn(async () => ({ data: [] }));
    zerodbService.updateRows = jest.fn(async () => ({ modified_count: 1 }));
    zerodbService.createTable = jest.fn(async () => ({}));
    zerodbService.listTables = jest.fn(async () => ({ data: [] }));
  });

  describe('tenancy field naming', () => {
    it('uses companyId, matching the rest of the codebase', () => {
      // The PRD writes organization_id, but nothing in this repo uses that
      // name and every company-scoping fix keys on companyId. Diverging here
      // would quietly opt these tables out of the existing scoping work.
      for (const model of [
        AccountingConnection,
        AccountingTransaction,
        CapitalReconciliation,
      ]) {
        expect(model.schema).toHaveProperty('companyId');
        expect(model.schema.companyId.required).toBe(true);
        expect(model.schema).not.toHaveProperty('organization_id');
        expect(model.schema).not.toHaveProperty('organizationId');
      }
    });

    it('names the three tables as the PRD specifies', () => {
      expect(AccountingConnection.tableName).toBe('accounting_connections');
      expect(AccountingTransaction.tableName).toBe('accounting_transactions');
      expect(CapitalReconciliation.tableName).toBe('capital_reconciliations');
    });
  });

  describe('AccountingConnection', () => {
    const valid = {
      companyId: 'company-a',
      provider: 'quickbooks',
      externalCompanyId: 'realm-123',
      accessToken: 'qb-access-token',
      refreshToken: 'qb-refresh-token',
    };

    it('encrypts both tokens at rest and never stores plaintext', async () => {
      await AccountingConnection.create(valid);

      const written = zerodbService.insertRow.mock.calls[0][1];

      expect(written.accessTokenEncrypted).toBeDefined();
      expect(written.refreshTokenEncrypted).toBeDefined();
      // The plaintext must not survive anywhere on the row.
      const serialized = JSON.stringify(written);
      expect(serialized).not.toContain('qb-access-token');
      expect(serialized).not.toContain('qb-refresh-token');
      expect(written.accessToken).toBeUndefined();
      expect(written.refreshToken).toBeUndefined();
    });

    it('round-trips the tokens through decryptTokens', async () => {
      await AccountingConnection.create(valid);
      const written = zerodbService.insertRow.mock.calls[0][1];

      const { accessToken, refreshToken } = AccountingConnection.decryptTokens(written);
      expect(accessToken).toBe('qb-access-token');
      expect(refreshToken).toBe('qb-refresh-token');
      // And the ciphertext is genuinely AES-GCM, not an encoding trick.
      expect(decrypt(written.accessTokenEncrypted)).toBe('qb-access-token');
    });

    it('withholds the encrypted tokens from sanitized output', async () => {
      await AccountingConnection.create(valid);
      const written = zerodbService.insertRow.mock.calls[0][1];

      const safe = AccountingConnection.sanitize(written);
      expect(safe.accessTokenEncrypted).toBeUndefined();
      expect(safe.refreshTokenEncrypted).toBeUndefined();
      expect(safe.companyId).toBe('company-a');
      expect(safe.externalCompanyId).toBe('realm-123');
    });

    it('defaults status to active', async () => {
      await AccountingConnection.create(valid);
      expect(zerodbService.insertRow.mock.calls[0][1].status).toBe('active');
    });

    it.each([
      ['missing companyId', { ...valid, companyId: undefined }, /companyId/],
      ['unknown provider', { ...valid, provider: 'sage' }, /provider/],
      ['missing externalCompanyId', { ...valid, externalCompanyId: undefined }, /externalCompanyId/],
      ['unknown status', { ...valid, status: 'wobbly' }, /status/],
    ])('rejects %s', async (_label, payload, expected) => {
      await expect(AccountingConnection.create(payload)).rejects.toThrow(expected);
      expect(zerodbService.insertRow).not.toHaveBeenCalled();
    });

    it('scopes lookups by company', async () => {
      await AccountingConnection.findByCompany('company-a');

      const [, opts] = zerodbService.queryTable.mock.calls[0];
      expect(opts.filter).toEqual(
        expect.objectContaining({ companyId: 'company-a', provider: 'quickbooks' })
      );
    });

    it('issues no query when no company is supplied', async () => {
      expect(await AccountingConnection.findByCompany(undefined)).toBeNull();
      expect(await AccountingConnection.findByConnectionId('conn-1', undefined)).toBeNull();
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
    });

    it('requires a company alongside a connectionId', async () => {
      await AccountingConnection.findByConnectionId('conn-1', 'company-a');

      const [, opts] = zerodbService.queryTable.mock.calls[0];
      // Looking a connection up by id alone would let one tenant read
      // another's by guessing.
      expect(opts.filter).toEqual(
        expect.objectContaining({ connectionId: 'conn-1', companyId: 'company-a' })
      );
    });

    it('supports a second provider without a schema change', () => {
      expect(AccountingConnection.VALID_PROVIDERS).toContain('quickbooks');
      expect(AccountingConnection.VALID_PROVIDERS).toContain('xero');
    });
  });

  describe('AccountingTransaction', () => {
    const valid = {
      companyId: 'company-a',
      connectionId: 'conn-1',
      provider: 'quickbooks',
      externalTransactionId: 'qb-txn-900',
      transactionType: 'deposit',
      transactionDate: '2026-09-10',
      amount: 100000,
      counterparty: 'Rely Ventures',
      description: 'Wire — SAFE',
    };

    it('stores a transaction with its provider id', async () => {
      await AccountingTransaction.create(valid);

      const written = zerodbService.insertRow.mock.calls[0][1];
      expect(written.externalTransactionId).toBe('qb-txn-900');
      expect(written.currency).toBe('USD');
      expect(written.transactionId).toMatch(/^atxn-/);
    });

    it('preserves a negative amount so outflows stay distinguishable', async () => {
      // Investor distributions are reconciliation targets too; coercing the
      // sign would make them look like deposits.
      await AccountingTransaction.create({ ...valid, amount: -25000 });
      expect(zerodbService.insertRow.mock.calls[0][1].amount).toBe(-25000);
    });

    it('keeps the raw provider payload for later matching work', async () => {
      const rawMetadata = { TxnType: 'Deposit', Line: [{ Amount: 100000 }] };
      await AccountingTransaction.create({ ...valid, rawMetadata });
      expect(zerodbService.insertRow.mock.calls[0][1].rawMetadata).toEqual(rawMetadata);
    });

    it.each([
      ['missing companyId', { ...valid, companyId: undefined }, /companyId/],
      ['missing connectionId', { ...valid, connectionId: undefined }, /connectionId/],
      ['missing externalTransactionId', { ...valid, externalTransactionId: undefined }, /externalTransactionId/],
      ['unknown transactionType', { ...valid, transactionType: 'wat' }, /transactionType/],
      ['non-numeric amount', { ...valid, amount: 'lots' }, /amount/],
      ['NaN amount', { ...valid, amount: NaN }, /amount/],
      ['missing transactionDate', { ...valid, transactionDate: undefined }, /transactionDate/],
    ])('rejects %s', async (_label, payload, expected) => {
      await expect(AccountingTransaction.create(payload)).rejects.toThrow(expected);
      expect(zerodbService.insertRow).not.toHaveBeenCalled();
    });

    describe('dedup on re-sync', () => {
      it('does not import a transaction this connection already has', async () => {
        zerodbService.queryTable.mockResolvedValue({
          data: [{ row_id: 'r1', row_data: { ...valid, transactionId: 'atxn-existing' } }],
        });

        const result = await AccountingTransaction.createIfNew(valid);

        expect(result.created).toBe(false);
        expect(result.transaction.transactionId).toBe('atxn-existing');
        expect(zerodbService.insertRow).not.toHaveBeenCalled();
      });

      it('imports it when the connection has not seen it', async () => {
        zerodbService.queryTable.mockResolvedValue({ data: [] });

        const result = await AccountingTransaction.createIfNew(valid);

        expect(result.created).toBe(true);
        expect(zerodbService.insertRow).toHaveBeenCalledTimes(1);
      });

      it('scopes the dedup check to the connection, not globally', async () => {
        // Two companies can hold the same provider-side id from different
        // QuickBooks realms; a global check would drop the second one.
        await AccountingTransaction.findByExternalId('qb-txn-900', 'conn-1');

        const [, opts] = zerodbService.queryTable.mock.calls[0];
        expect(opts.filter).toEqual(
          expect.objectContaining({
            externalTransactionId: 'qb-txn-900',
            connectionId: 'conn-1',
          })
        );
      });
    });

    describe('tenant isolation', () => {
      it('always constrains a listing by company', async () => {
        await AccountingTransaction.findByCompany('company-a', { transactionType: 'deposit' });

        const [, opts] = zerodbService.queryTable.mock.calls[0];
        expect(opts.filter).toEqual(
          expect.objectContaining({ companyId: 'company-a', transactionType: 'deposit' })
        );
      });
    });

    describe('findByCompany pagination (#1683 follow-up)', () => {
      /**
       * Found live: a company with 133 real synced transactions and a real
       * QuickBooks connection rendered "No transactions imported yet" on the
       * Capital Reconciliation page. accountingTransactionController.
       * listTransactions calls `findByCompany(companyId, { limit })` on
       * EVERY real request (the frontend never passes an explicit limit, so
       * this is always hit, not an edge case). Before this fix, `limit` was
       * merged into the ZeroDB query FILTER instead of forwarded as
       * pagination -- asking ZeroDB to match rows whose `limit` FIELD
       * equals e.g. 200, which no real transaction row has, silently
       * returning zero rows.
       */
      it('forwards limit as a query OPTION, not a filter field', async () => {
        await AccountingTransaction.findByCompany('company-a', { limit: 200 });

        const [, opts] = zerodbService.queryTable.mock.calls[0];
        expect(opts.filter).toEqual({ companyId: 'company-a' });
        expect(opts.filter.limit).toBeUndefined();
        expect(opts.limit).toBe(200);
      });

      it('forwards skip as a query OPTION, not a filter field, alongside a real filter', async () => {
        await AccountingTransaction.findByCompany('company-a', {
          skip: 50,
          transactionType: 'deposit',
        });

        const [, opts] = zerodbService.queryTable.mock.calls[0];
        expect(opts.filter).toEqual({ companyId: 'company-a', transactionType: 'deposit' });
        expect(opts.skip).toBe(50);
      });

      it('still works with no options at all', async () => {
        await AccountingTransaction.findByCompany('company-a');

        const [, opts] = zerodbService.queryTable.mock.calls[0];
        expect(opts.filter).toEqual({ companyId: 'company-a' });
      });

      it('returns nothing and issues no query without a company', async () => {
        expect(await AccountingTransaction.findByCompany(undefined)).toEqual([]);
        expect(await AccountingTransaction.findByCompany('')).toEqual([]);
        expect(await AccountingTransaction.findByConnection('conn-1', undefined)).toEqual([]);
        // An unscoped query here is the cross-tenant leak pattern from
        // #832/#834/#845-858; it must not be reachable.
        expect(zerodbService.queryTable).not.toHaveBeenCalled();
      });

      it('requires a company alongside a connection', async () => {
        await AccountingTransaction.findByConnection('conn-1', 'company-a');

        const [, opts] = zerodbService.queryTable.mock.calls[0];
        expect(opts.filter).toEqual(
          expect.objectContaining({ connectionId: 'conn-1', companyId: 'company-a' })
        );
      });
    });
  });

  describe('CapitalReconciliation', () => {
    const valid = {
      companyId: 'company-a',
      accountingTransactionId: 'atxn-1',
    };

    it('starts UNMATCHED with no capital record', async () => {
      await CapitalReconciliation.create(valid);

      const written = zerodbService.insertRow.mock.calls[0][1];
      expect(written.status).toBe('UNMATCHED');
      expect(written.capitalRecordId).toBeUndefined();
      expect(written.reconciliationId).toMatch(/^recon-/);
    });

    it('carries the five PRD statuses, exactly', () => {
      expect(CapitalReconciliation.VALID_STATUSES).toEqual([
        'MATCHED',
        'UNMATCHED',
        'REVIEW_REQUIRED',
        'RECONCILED',
        'IGNORED',
      ]);
    });

    it('refuses a capital record id with no record type', async () => {
      // Without the type the link cannot be resolved back to a table.
      await expect(
        CapitalReconciliation.create({ ...valid, capitalRecordId: 'safe-1' })
      ).rejects.toThrow(/capitalRecordType/);
      expect(zerodbService.insertRow).not.toHaveBeenCalled();
    });

    it.each([
      ['missing companyId', { ...valid, companyId: undefined }, /companyId/],
      ['missing accountingTransactionId', { ...valid, accountingTransactionId: undefined }, /accountingTransactionId/],
      ['unknown status', { ...valid, status: 'PENDING' }, /status/],
      ['unknown capitalRecordType', { ...valid, capitalRecordType: 'bitcoin' }, /capitalRecordType/],
      ['confidence above 1', { ...valid, confidenceScore: 1.4 }, /confidenceScore/],
      ['negative confidence', { ...valid, confidenceScore: -0.2 }, /confidenceScore/],
    ])('rejects %s', async (_label, payload, expected) => {
      await expect(CapitalReconciliation.create(payload)).rejects.toThrow(expected);
      expect(zerodbService.insertRow).not.toHaveBeenCalled();
    });

    describe('confidence tiers (PRD section 5)', () => {
      it.each([
        [0.98, 'high'],
        [0.9, 'high'],
        [0.75, 'medium'],
        [0.6, 'medium'],
        [0.4, 'low'],
        [0.3, 'low'],
        [0.1, 'none'],
        [0, 'none'],
      ])('scores %s as %s', (score, tier) => {
        expect(CapitalReconciliation.confidenceTier(score)).toBe(tier);
      });

      it('treats a non-number as no match', () => {
        expect(CapitalReconciliation.confidenceTier(undefined)).toBe('none');
        expect(CapitalReconciliation.confidenceTier(NaN)).toBe('none');
      });

      it('only auto-matches high confidence', () => {
        // The PRD forbids changing capitalization on a low-confidence match
        // alone, so medium must not auto-match either.
        expect(CapitalReconciliation.isAutoMatchable(0.95)).toBe(true);
        expect(CapitalReconciliation.isAutoMatchable(0.7)).toBe(false);
        expect(CapitalReconciliation.isAutoMatchable(0.35)).toBe(false);
      });
    });

    describe('recordDecision', () => {
      it('writes the status, actor and timestamp scoped to the company', async () => {
        // findOneAndUpdate reads before it writes, so the row has to exist.
        // Note the write itself goes out as a raw client.put when the doc
        // carries a row_id (updateRows is only the fallback path), so this
        // asserts the payload that reaches ZeroDB rather than naming an
        // internal method that could legitimately change.
        zerodbService.queryTable.mockResolvedValue({
          data: [{
            row_id: 'r1',
            row_data: {
              reconciliationId: 'recon-1',
              companyId: 'company-a',
              status: 'MATCHED',
            },
          }],
        });
        const put = jest.fn(async () => ({ data: {} }));
        zerodbService.client = { put };
        zerodbService._withRetry = jest.fn((fn) => fn());
        zerodbService.projectId = 'proj-test';

        await CapitalReconciliation.recordDecision('recon-1', 'company-a', {
          status: 'RECONCILED',
          matchedBy: 'user-7',
          notes: 'Matches the Rely Ventures SAFE',
        });

        expect(put).toHaveBeenCalledTimes(1);
        const [url, body] = put.mock.calls[0];
        // Written by row_id, which is the only id ZeroDB rows actually carry.
        expect(url).toContain('/capital_reconciliations/rows/r1');
        expect(body.row_data).toEqual(
          expect.objectContaining({
            status: 'RECONCILED',
            matchedBy: 'user-7',
            notes: 'Matches the Rely Ventures SAFE',
            companyId: 'company-a',
          })
        );
        expect(body.row_data.matchedAt).toBeDefined();
      });

      it('finds the row by both reconciliationId and companyId', async () => {
        zerodbService.queryTable.mockResolvedValue({ data: [] });

        await CapitalReconciliation.recordDecision('recon-1', 'company-a', {
          status: 'IGNORED',
        });

        // The read that precedes the write must itself be company-scoped, or
        // one tenant could settle another's reconciliation by id.
        const [, opts] = zerodbService.queryTable.mock.calls[0];
        expect(opts.filter).toEqual(
          expect.objectContaining({ reconciliationId: 'recon-1', companyId: 'company-a' })
        );
      });

      it('refuses an unknown status rather than writing it', async () => {
        await expect(
          CapitalReconciliation.recordDecision('recon-1', 'company-a', { status: 'MAYBE' })
        ).rejects.toThrow(/status/);
        expect(zerodbService.updateRows).not.toHaveBeenCalled();
      });

      it('refuses to act without a company scope', async () => {
        await expect(
          CapitalReconciliation.recordDecision('recon-1', undefined, { status: 'IGNORED' })
        ).rejects.toThrow(/companyId/);
        expect(zerodbService.updateRows).not.toHaveBeenCalled();
      });
    });

    describe('tenant isolation', () => {
      it('constrains listings by company', async () => {
        await CapitalReconciliation.findByCompany('company-a', { status: 'RECONCILED' });

        const [, opts] = zerodbService.queryTable.mock.calls[0];
        expect(opts.filter).toEqual(
          expect.objectContaining({ companyId: 'company-a', status: 'RECONCILED' })
        );
      });

      it('returns nothing and issues no query without a company', async () => {
        expect(await CapitalReconciliation.findByCompany(undefined)).toEqual([]);
        expect(await CapitalReconciliation.findPending(undefined)).toEqual([]);
        expect(await CapitalReconciliation.findByTransaction('atxn-1', undefined)).toBeNull();
        expect(zerodbService.queryTable).not.toHaveBeenCalled();
      });
    });

    describe('findByCompany pagination (#1683 follow-up)', () => {
      /**
       * Same bug and same fix as AccountingTransaction.findByCompany:
       * accountingTransactionController.listTransactions's reconciliation
       * join now calls `CapitalReconciliation.findByCompany(companyId,
       * { limit: MAX_PAGE_SIZE })` for every real request (batched instead
       * of one findByTransaction call per transaction, to fix a real N+1 --
       * a company with 133 real synced transactions took 16+ seconds).
       * Before this fix, `limit` was merged into the ZeroDB query FILTER
       * instead of forwarded as pagination -- asking ZeroDB to match rows
       * whose `limit` FIELD equals e.g. 1000, which no real reconciliation
       * row has, silently returning zero rows.
       */
      it('forwards limit as a query OPTION, not a filter field', async () => {
        await CapitalReconciliation.findByCompany('company-a', { limit: 1000 });

        const [, opts] = zerodbService.queryTable.mock.calls[0];
        expect(opts.filter).toEqual({ companyId: 'company-a' });
        expect(opts.filter.limit).toBeUndefined();
        expect(opts.limit).toBe(1000);
      });

      it('forwards skip as a query OPTION, not a filter field, alongside a real filter', async () => {
        await CapitalReconciliation.findByCompany('company-a', {
          skip: 50,
          status: 'RECONCILED',
        });

        const [, opts] = zerodbService.queryTable.mock.calls[0];
        expect(opts.filter).toEqual({ companyId: 'company-a', status: 'RECONCILED' });
        expect(opts.skip).toBe(50);
      });

      it('excludes settled rows from the pending queue', async () => {
        zerodbService.queryTable.mockResolvedValue({
          data: [
            { row_id: 'r1', row_data: { companyId: 'company-a', status: 'MATCHED' } },
            { row_id: 'r2', row_data: { companyId: 'company-a', status: 'REVIEW_REQUIRED' } },
            { row_id: 'r3', row_data: { companyId: 'company-a', status: 'UNMATCHED' } },
            { row_id: 'r4', row_data: { companyId: 'company-a', status: 'RECONCILED' } },
            { row_id: 'r5', row_data: { companyId: 'company-a', status: 'IGNORED' } },
          ],
        });

        const pending = await CapitalReconciliation.findPending('company-a');

        expect(pending.map((r) => r.status).sort()).toEqual([
          'MATCHED',
          'REVIEW_REQUIRED',
          'UNMATCHED',
        ]);
      });
    });
  });
});
