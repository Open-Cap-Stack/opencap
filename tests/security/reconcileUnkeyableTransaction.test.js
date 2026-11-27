/**
 * Issue #1897, but not the gap it was filed for.
 *
 * #1897 reports that no reconciliation row is created for "a transaction the
 * matcher never touched", and proposes either (1) having the sync path always
 * create an UNMATCHED row, or (2) a new endpoint that creates one on demand.
 *
 * Option 1 turns out to be ALREADY IMPLEMENTED: `reconcileCompany` iterates
 * every transaction for the company with no limit and creates a row for each,
 * including `status: 'UNMATCHED'` with notes "No candidate capital record
 * matched" when nothing scores. Measured directly against the real service, so
 * `/link` already reaches those rows and criterion 6 is met for them.
 *
 * What is NOT met is the narrow case this file fixes: a transaction that cannot
 * be KEYED. `reconcileCompany` read
 *
 *     transaction.transactionId || transaction.row_id || transaction._id
 *
 * while the reader (accountingTransactionController's `transactionKey`) reads
 *
 *     row.transactionId || row.row_id || null
 *
 * and only attempts the join `if (txId)`. When a transaction had neither field,
 * TWO things went wrong, and the second is worse than the first:
 *
 *   1. A row was written with `accountingTransactionId: undefined` — unjoinable
 *      by any reader, so the transaction reports `reconciliation: null` forever
 *      while the orphan still counts toward the company's queue.
 *
 *   2. The idempotence lookup DEGRADED INTO A COMPANY-WIDE MATCH.
 *      `{ companyId, accountingTransactionId: undefined }` serialises to
 *      `{"companyId":"..."}` — the undefined term disappears, which is open
 *      issue #1033's shape — so it matched the company's FIRST reconciliation
 *      row, `existing` came back truthy, and the transaction was silently
 *      skipped with nothing recorded anywhere.
 *
 * Which of the two happened depended only on whether the company already had a
 * row, so the same input either orphaned a row or vanished. Both are now
 * refused loudly into `results.errors`, the channel the caller already reports.
 *
 * The `|| transaction._id` fallback was dead regardless — ZeroDB rows carry only
 * `row_id`, never `_id` — and dropping it removes a third spelling the reader
 * never looked for.
 */

const svc = require('../../services/capitalReconciliationService');
const AccountingTransaction = require('../../models/AccountingTransaction');
const CapitalReconciliation = require('../../models/CapitalReconciliation');

const COMPANY = 'COMP-1897-TEST';

/** Stub the two reads and capture every row the matcher writes. */
function harness({ transactions, existingRow = null }) {
  const created = [];
  jest.spyOn(AccountingTransaction, 'find').mockResolvedValue(transactions);
  jest.spyOn(CapitalReconciliation, 'findOne').mockResolvedValue(existingRow);
  jest.spyOn(CapitalReconciliation, 'create').mockImplementation(async (row) => {
    created.push(row);
    return row;
  });
  return created;
}

afterEach(() => jest.restoreAllMocks());

describe('#1897 an unkeyable transaction is refused, not orphaned or dropped', () => {
  const UNKEYABLE = { companyId: COMPANY, amount: 100, date: '2026-01-01' };

  it('writes no row for a transaction with neither transactionId nor row_id', () => {
    const created = harness({ transactions: [UNKEYABLE] });
    return svc.reconcileCompany(COMPANY).then(() => {
      // The orphan that used to be written.
      expect(created).toHaveLength(0);
    });
  });

  it('never writes an undefined accountingTransactionId', async () => {
    const created = harness({ transactions: [UNKEYABLE] });
    await svc.reconcileCompany(COMPANY);
    for (const row of created) {
      expect(row.accountingTransactionId).toBeTruthy();
    }
  });

  it('records the refusal as an error instead of failing silently', async () => {
    harness({ transactions: [UNKEYABLE] });
    const result = await svc.reconcileCompany(COMPANY);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/no transactionId or row_id/i);
    // Not counted as a successful outcome in any bucket.
    expect(result.matched).toBe(0);
    expect(result.reviewRequired).toBe(0);
    expect(result.unmatched).toBe(0);
  });

  /**
   * The #1033-shaped half. Before the fix, an unkeyable transaction arriving at
   * a company that ALREADY had any reconciliation row took a completely
   * different path: the degenerate filter matched that unrelated row, `existing`
   * was truthy, and the transaction was skipped with no row and no error.
   *
   * So this is the same input as above with one piece of unrelated state
   * changed, and it must now behave identically. That equivalence is the actual
   * invariant — the old code's behaviour depended on data it never looked at.
   */
  it('behaves the same whether or not the company already has a row', async () => {
    const withoutExisting = harness({ transactions: [UNKEYABLE], existingRow: null });
    const a = await svc.reconcileCompany(COMPANY);
    jest.restoreAllMocks();

    const withExisting = harness({
      transactions: [UNKEYABLE],
      // An unrelated row for the same company — what the degenerate filter hit.
      existingRow: { reconciliationId: 'rec_unrelated', companyId: COMPANY, accountingTransactionId: 'TX-SOMETHING-ELSE' },
    });
    const b = await svc.reconcileCompany(COMPANY);

    expect(withoutExisting).toHaveLength(0);
    expect(withExisting).toHaveLength(0);
    expect(b.errors).toEqual(a.errors);
    expect(b.transactionsProcessed).toBe(a.transactionsProcessed);
  });

  it('one unkeyable transaction does not stop the keyable ones', async () => {
    // The per-row isolation the service already promises, extended to this case.
    const created = harness({
      transactions: [
        UNKEYABLE,
        { transactionId: 'TX-GOOD-1', companyId: COMPANY, amount: 250, date: '2026-01-02' },
        { row_id: 'ROW-GOOD-2', companyId: COMPANY, amount: 375, date: '2026-01-03' },
      ],
    });
    const result = await svc.reconcileCompany(COMPANY);

    expect(created.map((r) => r.accountingTransactionId).sort()).toEqual(['ROW-GOOD-2', 'TX-GOOD-1']);
    expect(result.errors).toHaveLength(1);
  });

  describe('the key the writer uses is the key the reader can recompute', () => {
    it('keys on transactionId when present', async () => {
      const created = harness({
        transactions: [{ transactionId: 'TX-A', row_id: 'ROW-A', companyId: COMPANY, amount: 1, date: '2026-01-01' }],
      });
      await svc.reconcileCompany(COMPANY);
      // Reader precedence is transactionId first, so the writer must agree.
      expect(created[0].accountingTransactionId).toBe('TX-A');
    });

    it('falls back to row_id, which is the only id ZeroDB rows carry', async () => {
      const created = harness({
        transactions: [{ row_id: 'ROW-B', companyId: COMPANY, amount: 1, date: '2026-01-01' }],
      });
      await svc.reconcileCompany(COMPANY);
      expect(created[0].accountingTransactionId).toBe('ROW-B');
    });

    it('does NOT key on _id, which no reader looks for', async () => {
      // ZeroDB rows have only row_id. An _id-keyed row would be unjoinable in
      // exactly the way this issue is about.
      const created = harness({
        transactions: [{ _id: 'MONGO-STYLE-ID', companyId: COMPANY, amount: 1, date: '2026-01-01' }],
      });
      const result = await svc.reconcileCompany(COMPANY);
      expect(created).toHaveLength(0);
      expect(result.errors).toHaveLength(1);
    });

    it('agrees with the reader implementation, not a copy of it', () => {
      // Reading the controller's own key function rather than restating its
      // fields keeps the two from drifting apart again — drift is the bug.
      const fs = require('fs');
      const path = require('path');
      const controller = fs.readFileSync(
        path.join(__dirname, '..', '..', 'controllers', 'accountingTransactionController.js'),
        'utf8'
      );
      const readerKey = /const transactionKey = \(row\) =>\s*(.+);/.exec(controller);
      expect(readerKey).not.toBeNull();

      const fields = [...readerKey[1].matchAll(/row\?\.(\w+)/g)].map((m) => m[1]);
      expect(fields).toEqual(['transactionId', 'row_id']);

      const service = fs.readFileSync(
        path.join(__dirname, '..', '..', 'services', 'capitalReconciliationService.js'),
        'utf8'
      );
      const writerKey = /const txId = (.+);/.exec(service);
      expect(writerKey).not.toBeNull();
      const writerFields = [...writerKey[1].matchAll(/transaction\.(\w+)/g)].map((m) => m[1]);
      expect(writerFields).toEqual(fields);
    });
  });

  /**
   * ANTI-VACUITY FLOOR.
   *
   * Most assertions above expect zero rows written, so a `reconcileCompany`
   * that wrote nothing at all — or threw immediately — would satisfy them while
   * breaking the entire matching engine. Pin that the normal path still works,
   * and specifically that #1897's own premise (an unmatchable transaction DOES
   * get a row) holds, since that is what makes /link reachable for it.
   */
  describe('the matcher still does its job', () => {
    it('an unmatchable but keyable transaction still gets an UNMATCHED row', async () => {
      // This is #1897's stated gap, and it is already closed. If this ever
      // fails, option 1 really is needed and this file is the wrong fix.
      const created = harness({
        transactions: [{ transactionId: 'TX-NOMATCH', companyId: COMPANY, amount: 999999999, date: '2026-01-01' }],
      });
      const result = await svc.reconcileCompany(COMPANY);

      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({
        accountingTransactionId: 'TX-NOMATCH',
        status: 'UNMATCHED',
        companyId: COMPANY,
      });
      expect(result.unmatched).toBe(1);
      expect(result.errors).toHaveLength(0);
    });

    it('still refuses to run unscoped', async () => {
      harness({ transactions: [] });
      await expect(svc.reconcileCompany('')).rejects.toThrow(/companyId/i);
    });

    it('still skips a transaction belonging to another company', async () => {
      const created = harness({
        transactions: [{ transactionId: 'TX-OTHER', companyId: 'COMP-SOMEONE-ELSE', amount: 100, date: '2026-01-01' }],
      });
      const result = await svc.reconcileCompany(COMPANY);
      expect(created).toHaveLength(0);
      // Cross-tenant rows are skipped before processing, not errored.
      expect(result.transactionsProcessed).toBe(0);
      expect(result.errors).toHaveLength(0);
    });

    it('still honours idempotence for a genuinely existing row', async () => {
      const created = harness({
        transactions: [{ transactionId: 'TX-DUP', companyId: COMPANY, amount: 100, date: '2026-01-01' }],
        existingRow: { reconciliationId: 'rec_1', companyId: COMPANY, accountingTransactionId: 'TX-DUP' },
      });
      await svc.reconcileCompany(COMPANY);
      expect(created).toHaveLength(0);
    });
  });
});
