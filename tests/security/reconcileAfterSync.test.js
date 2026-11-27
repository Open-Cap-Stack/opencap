'use strict';

/**
 * Issue #1682 — the sync→matching seam.
 *
 * #763 (sync) and #764 (matching engine) were each built correctly and never
 * connected. `capitalReconciliationService.reconcileCompany` is the only code
 * path that creates `CapitalReconciliation` rows and had ZERO production
 * callers — 26 invocations, all in tests. So the engine was thoroughly
 * unit-tested and completely unreachable, and five of #759's MVP acceptance
 * criteria returned well-formed empty payloads.
 *
 * Criteria 7 and 8 are the subtle ones: `openCapTotal` is defined as
 * `reconciledTotal`, so it was always 0, and `difference = quickbooksTotal - 0`
 * made *everything* a discrepancy. A dashboard built against that renders a
 * complete reconciliation view showing 100% unreconciled, which reads as a DATA
 * problem rather than a missing call.
 *
 * WHY THESE TESTS ASSERT THE EFFECT
 *
 * `POST /sync` already answered 200 while creating no rows, so a status-code
 * assertion passes against the bug. Same lesson as #1550, #1603 and #1623, which
 * this repo keeps re-learning: when the failure is success-shaped, only the
 * stored state distinguishes fixed from broken.
 *
 * WHY THE SERVICE AND NOT THE CONTROLLER
 *
 * The issue suggested wiring this in the controller so a matcher failure could
 * not be mistaken for a sync failure. That second goal is right and is kept —
 * the matcher's outcome is reported separately in the summary and never throws.
 * But the placement follows quickbooksSyncController's OWN header: "an
 * ownership or scoping rule that lives only in a controller is absent from
 * every other caller of the same service." There is already a second caller
 * (`manualSync`), and a scheduled path is a stated future phase. Wiring in the
 * controller would leave both unmatched.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/quickbooksService', () => ({
  isConfigured: jest.fn().mockReturnValue(true),
  queryEntity: jest.fn(),
  SUPPORTED_ENTITIES: ['Deposit', 'Payment', 'JournalEntry'],
}));
jest.mock('../../models/AccountingConnection', () => ({
  findByCompany: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
}));
jest.mock('../../models/AccountingTransaction', () => ({
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn().mockResolvedValue(null),
  create: jest.fn().mockResolvedValue({}),
}));
jest.mock('../../services/capitalReconciliationService', () => ({
  reconcileCompany: jest.fn(),
}));

const quickbooksService = require('../../services/quickbooksService');
const AccountingConnection = require('../../models/AccountingConnection');
const capitalReconciliationService = require('../../services/capitalReconciliationService');
const quickbooksSyncService = require('../../services/quickbooksSyncService');

const COMPANY = 'COMP-1682';

beforeEach(() => {
  jest.clearAllMocks();
  AccountingConnection.findByCompany.mockResolvedValue({
    connectionId: 'conn-1',
    companyId: COMPANY,
    status: 'active',
    lastSyncedAt: null,
  });
  AccountingConnection.updateOne.mockResolvedValue({ modifiedCount: 1 });
  quickbooksService.queryEntity.mockResolvedValue([]);
  capitalReconciliationService.reconcileCompany.mockResolvedValue({
    transactionsProcessed: 3, matched: 1, reviewRequired: 1, unmatched: 1, errors: [],
  });
});

describe('#1682 a sync triggers matching', () => {
  it('calls reconcileCompany after a successful sync, scoped to the same company', async () => {
    // The dead seam itself. Pre-fix syncTransactions ended by updating
    // lastSyncedAt and returning; the matcher was never invoked, so
    // capital_reconciliations stayed empty forever.
    await quickbooksSyncService.syncTransactions(COMPANY, {});

    expect(capitalReconciliationService.reconcileCompany).toHaveBeenCalledTimes(1);
    expect(capitalReconciliationService.reconcileCompany).toHaveBeenCalledWith(COMPANY);
  });

  it('reports the matching outcome in the summary, so a caller can see it ran', async () => {
    // Criteria 4-8 depend on this having happened; a caller that cannot tell
    // whether it ran cannot distinguish "no matches" from "never attempted" —
    // the #1082 silent-zero shape.
    const summary = await quickbooksSyncService.syncTransactions(COMPANY, {});

    expect(summary.matching).toBeDefined();
    expect(summary.matching.ok).toBe(true);
    expect(summary.matching.matched).toBe(1);
    expect(summary.matching.reviewRequired).toBe(1);
  });

  it('manualSync triggers matching too, not only the request path', async () => {
    // The reason this is wired in the SERVICE: manualSync is a second caller
    // today, and a scheduled path is a stated future phase. A controller-level
    // wiring would leave both unmatched.
    await quickbooksSyncService.manualSync(COMPANY);

    expect(capitalReconciliationService.reconcileCompany).toHaveBeenCalledWith(COMPANY);
  });
});

describe('#1682 a matcher failure must not fail a successful sync', () => {
  it('still resolves, and still records the sync as successful', async () => {
    // The sync genuinely succeeded and the transactions are durably stored.
    // 500ing it would make a client retry a sync that already worked.
    capitalReconciliationService.reconcileCompany.mockRejectedValue(new Error('matcher exploded'));

    const summary = await quickbooksSyncService.syncTransactions(COMPANY, {});

    expect(summary.completedAt).toBeTruthy();
    // The connection is still marked active — the sync did not fail.
    const statusWrites = AccountingConnection.updateOne.mock.calls.map((c) => c[1]);
    expect(statusWrites.some((w) => w.status === 'active')).toBe(true);
    expect(statusWrites.some((w) => w.status === 'error')).toBe(false);
  });

  it('reports the failure rather than swallowing it', async () => {
    // #1623's lesson: a write path that cannot fail visibly is how this class
    // of bug survives. A silent catch here would recreate #1682 in a new form —
    // matching that never happens, with nothing to notice.
    capitalReconciliationService.reconcileCompany.mockRejectedValue(new Error('matcher exploded'));

    const summary = await quickbooksSyncService.syncTransactions(COMPANY, {});

    expect(summary.matching.ok).toBe(false);
    expect(summary.matching.error).toMatch(/matcher exploded/);
  });
});

describe('#1682 re-running is safe — asserted, not assumed', () => {
  // The issue flagged this as "worth deciding rather than assuming". The engine
  // IS idempotent by construction (capitalReconciliationService.js:278-282 skips
  // any transaction that already has a row), and the comment there states the
  // reason: a RECONCILED or IGNORED row is a HUMAN verdict that a later run must
  // never revert to a suggestion. Pinned here so the sync-side wiring cannot
  // silently start violating it.
  const realService = jest.requireActual('../../services/capitalReconciliationService');

  it('the engine skips a transaction that already has a reconciliation row', () => {
    const src = require('fs').readFileSync(
      require.resolve('../../services/capitalReconciliationService'), 'utf8'
    );

    // The existence check must come BEFORE any row is created, or a second run
    // duplicates the review queue.
    const existsCheckAt = src.indexOf('CapitalReconciliation.findOne');
    const createAt = src.indexOf('CapitalReconciliation.create');

    expect(existsCheckAt).toBeGreaterThan(-1);
    expect(createAt).toBeGreaterThan(-1);
    expect(existsCheckAt).toBeLessThan(createAt);
  });

  it('exports reconcileCompany, so the seam this issue wires is the real one', () => {
    // Anti-vacuity: if the export were renamed, the mock above would be
    // satisfying a function nothing calls.
    expect(typeof realService.reconcileCompany).toBe('function');
  });
});
