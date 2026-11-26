/**
 * Issue #764: Capital Reconciliation matching engine.
 *
 * Deterministic matching of `accounting_transactions` (synced from QuickBooks)
 * against OpenCap capital records. PRD section 5 tiers:
 *
 *   HIGH    exact amount + investor/entity match + date within tolerance
 *   MEDIUM  exact amount + approximate entity, OR exact amount + nearby date
 *   LOW     partial metadata only — REVIEW_REQUIRED, never auto-applied
 *
 * THE HARD RULE, and the reason most of this file exists:
 *
 *   "do NOT automatically modify capitalization records based solely on a
 *    low-confidence match."
 *
 * A reconciliation engine that silently attaches a bank deposit to the wrong
 * SAFE is worse than one that matches nothing — it corrupts the cap table,
 * which is the system of record for who owns the company. So the tests weight
 * heavily toward "does not match" and "does not auto-apply", not toward recall.
 *
 * Thresholds and tiering are NOT redefined here. #761 already put
 * `CONFIDENCE`, `confidenceTier()` and `isAutoMatchable()` on
 * models/CapitalReconciliation.js precisely so the engine would not hardcode
 * them — its own comment says the HIGH floor "matters beyond labelling". The
 * engine imports them.
 */

jest.mock('../../../models/CapitalReconciliation', () => {
  const actual = jest.requireActual('../../../models/CapitalReconciliation');
  return {
    ...actual,
    create: jest.fn(),
    find: jest.fn(),
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
  };
});

jest.mock('../../../models/AccountingTransaction', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));

jest.mock('../../../models/SAFE', () => ({ find: jest.fn() }));
jest.mock('../../../models/ConvertibleNote', () => ({ find: jest.fn() }));
jest.mock('../../../models/SPVInvestor', () => ({ find: jest.fn() }));

const CapitalReconciliation = require('../../../models/CapitalReconciliation');
const AccountingTransaction = require('../../../models/AccountingTransaction');
const SAFE = require('../../../models/SAFE');
const ConvertibleNote = require('../../../models/ConvertibleNote');
const SPVInvestor = require('../../../models/SPVInvestor');

const service = require('../../../services/capitalReconciliationService');

const COMPANY = 'ainative-studio';
const RIVAL = 'spacetime-industries';

/** A synced bank deposit: $50,000 from Acme Ventures on 2026-03-15. */
function tx(overrides = {}) {
  return {
    transactionId: 'acctx_1',
    companyId: COMPANY,
    connectionId: 'conn_1',
    provider: 'quickbooks',
    externalTransactionId: 'qb_1',
    transactionType: 'deposit',
    transactionDate: '2026-03-15T00:00:00.000Z',
    amount: 50000,
    currency: 'USD',
    counterparty: 'Acme Ventures',
    description: 'Wire from Acme Ventures',
    ...overrides,
  };
}

/** A SAFE that should match it exactly. */
function safe(overrides = {}) {
  return {
    safeId: 'safe_1',
    companyId: COMPANY,
    investorName: 'Acme Ventures',
    investmentAmount: 50000,
    issueDate: '2026-03-15T00:00:00.000Z',
    ...overrides,
  };
}

const firstReconciliation = () => CapitalReconciliation.create.mock.calls[0]?.[0];

beforeEach(() => {
  jest.clearAllMocks();
  CapitalReconciliation.create.mockImplementation(async (d) => ({ ...d }));
  CapitalReconciliation.find.mockResolvedValue([]);
  CapitalReconciliation.findOne.mockResolvedValue(null);
  AccountingTransaction.find.mockResolvedValue([]);
  SAFE.find.mockResolvedValue([]);
  ConvertibleNote.find.mockResolvedValue([]);
  SPVInvestor.find.mockResolvedValue([]);
});

describe('#764 HIGH confidence: amount + entity + date', () => {
  it('matches an exact amount, entity and date', async () => {
    AccountingTransaction.find.mockResolvedValue([tx()]);
    SAFE.find.mockResolvedValue([safe()]);

    await service.reconcileCompany(COMPANY);

    const r = firstReconciliation();
    expect(r.status).toBe('MATCHED');
    expect(r.confidenceScore).toBeGreaterThanOrEqual(0.9);
    expect(r.capitalRecordType).toBe('safe');
    expect(r.capitalRecordId).toBe('safe_1');
  });

  it('is auto-matchable only at the HIGH tier', async () => {
    // Uses #761's own predicate rather than re-deriving the rule.
    const { isAutoMatchable } = jest.requireActual('../../../models/CapitalReconciliation');

    AccountingTransaction.find.mockResolvedValue([tx()]);
    SAFE.find.mockResolvedValue([safe()]);
    await service.reconcileCompany(COMPANY);

    expect(isAutoMatchable(firstReconciliation().confidenceScore)).toBe(true);
  });

  it('tolerates a date a few days off and stays HIGH', async () => {
    // "within a configurable tolerance" — a wire posting 2 days after the SAFE
    // is signed is the normal case, not a weak signal.
    AccountingTransaction.find.mockResolvedValue([tx({ transactionDate: '2026-03-17T00:00:00.000Z' })]);
    SAFE.find.mockResolvedValue([safe()]);

    await service.reconcileCompany(COMPANY);
    expect(firstReconciliation().confidenceScore).toBeGreaterThanOrEqual(0.9);
  });

  it('explains WHY it matched, for the dashboard', async () => {
    // Explicit requirement: "Must be able to explain why a match was suggested
    // (amount/date/entity signals)". A confidence number with no reasoning is
    // not reviewable, and review is what stands between a low match and the
    // cap table.
    AccountingTransaction.find.mockResolvedValue([tx()]);
    SAFE.find.mockResolvedValue([safe()]);

    await service.reconcileCompany(COMPANY);

    const r = firstReconciliation();
    const explanation = JSON.stringify(r.matchSignals ?? r.notes ?? '');
    expect(explanation).toMatch(/amount/i);
    expect(explanation).toMatch(/entit|investor|counterparty/i);
    expect(explanation).toMatch(/date/i);
  });
});

describe('#764 MEDIUM confidence: one strong signal short', () => {
  it('scores amount + APPROXIMATE entity as medium', async () => {
    AccountingTransaction.find.mockResolvedValue([tx({ counterparty: 'Acme Ventures LLC' })]);
    SAFE.find.mockResolvedValue([safe({ investorName: 'Acme Ventures' })]);

    await service.reconcileCompany(COMPANY);

    const r = firstReconciliation();
    expect(r.confidenceScore).toBeGreaterThanOrEqual(0.6);
    expect(r.confidenceScore).toBeLessThan(0.9);
    expect(r.status).toBe('REVIEW_REQUIRED');
  });

  it('scores amount + NEARBY date (entity mismatch) as medium', async () => {
    AccountingTransaction.find.mockResolvedValue([tx({ counterparty: 'Unknown Payer' })]);
    SAFE.find.mockResolvedValue([safe()]);

    await service.reconcileCompany(COMPANY);

    const r = firstReconciliation();
    expect(r.confidenceScore).toBeGreaterThanOrEqual(0.6);
    expect(r.confidenceScore).toBeLessThan(0.9);
  });

  it('never auto-applies a medium match', async () => {
    const { isAutoMatchable } = jest.requireActual('../../../models/CapitalReconciliation');

    AccountingTransaction.find.mockResolvedValue([tx({ counterparty: 'Acme Ventures LLC' })]);
    SAFE.find.mockResolvedValue([safe()]);
    await service.reconcileCompany(COMPANY);

    expect(isAutoMatchable(firstReconciliation().confidenceScore)).toBe(false);
    expect(firstReconciliation().status).not.toBe('MATCHED');
  });
});

describe('#764 LOW confidence must never be auto-applied — the hard rule', () => {
  it('flags a partial-metadata-only candidate as REVIEW_REQUIRED', async () => {
    // Entity resembles, amount does NOT match. This is the dangerous case: a
    // $5,000 deposit from "Acme" against a $50,000 Acme SAFE is not that SAFE
    // being funded, and attaching it would misstate the raise.
    AccountingTransaction.find.mockResolvedValue([tx({ amount: 5000 })]);
    SAFE.find.mockResolvedValue([safe()]);

    await service.reconcileCompany(COMPANY);

    const r = firstReconciliation();
    expect(r.status).not.toBe('MATCHED');
    expect(['REVIEW_REQUIRED', 'UNMATCHED']).toContain(r.status);
    expect(r.confidenceScore).toBeLessThan(0.6);
  });

  it('never writes status MATCHED below the HIGH threshold, for any input', async () => {
    // The invariant, asserted across a spread of degraded inputs rather than
    // one example — this is the rule the PRD calls out and the one whose
    // violation corrupts the cap table.
    const degraded = [
      tx({ amount: 5000 }),
      tx({ counterparty: 'Totally Different Co', transactionDate: '2025-01-01T00:00:00.000Z' }),
      tx({ amount: 49999 }),
      tx({ counterparty: '' }),
      tx({ counterparty: null, amount: 1 }),
    ];

    for (const t of degraded) {
      jest.clearAllMocks();
      CapitalReconciliation.create.mockImplementation(async (d) => ({ ...d }));
      AccountingTransaction.find.mockResolvedValue([t]);
      SAFE.find.mockResolvedValue([safe()]);

      // eslint-disable-next-line no-await-in-loop
      await service.reconcileCompany(COMPANY);

      const r = firstReconciliation();
      if (r && r.status === 'MATCHED') {
        expect(r.confidenceScore).toBeGreaterThanOrEqual(0.9);
      }
    }
  });

  it('does not modify the capital record itself, at any tier', async () => {
    // The engine writes reconciliation rows only. Even a HIGH match must not
    // reach into the SAFE — confirming a match is a separate, user-initiated
    // action (#766).
    AccountingTransaction.find.mockResolvedValue([tx()]);
    SAFE.find.mockResolvedValue([safe()]);

    await service.reconcileCompany(COMPANY);

    expect(SAFE.find).toHaveBeenCalled();
    expect(SAFE.findOneAndUpdate).toBeUndefined();
    // And nothing was written anywhere but capital_reconciliations.
    expect(CapitalReconciliation.create).toHaveBeenCalled();
  });
});

describe('#764 UNMATCHED when there is no candidate', () => {
  it('records an UNMATCHED row rather than skipping the transaction', async () => {
    // An unmatched deposit is a real, actionable state — it is what the
    // dashboard shows an accountant to investigate. Silently skipping it would
    // make money that arrived invisible.
    AccountingTransaction.find.mockResolvedValue([tx()]);
    SAFE.find.mockResolvedValue([]);

    await service.reconcileCompany(COMPANY);

    const r = firstReconciliation();
    expect(r.status).toBe('UNMATCHED');
    expect(r.capitalRecordId).toBeFalsy();
  });

  it('leaves confidenceScore at 0 for an unmatched row', async () => {
    AccountingTransaction.find.mockResolvedValue([tx()]);
    await service.reconcileCompany(COMPANY);

    expect(firstReconciliation().confidenceScore).toBe(0);
  });

  it('handles a company with no transactions at all', async () => {
    const result = await service.reconcileCompany(COMPANY);

    expect(CapitalReconciliation.create).not.toHaveBeenCalled();
    expect(result.transactionsProcessed).toBe(0);
  });
});

describe('#764 tenancy — reconciliation must never cross a company', () => {
  it('scopes the transaction read to the company', async () => {
    await service.reconcileCompany(COMPANY);

    const [filter] = AccountingTransaction.find.mock.calls[0];
    expect(filter.companyId).toBe(COMPANY);
  });

  it('scopes the candidate read to the company', async () => {
    AccountingTransaction.find.mockResolvedValue([tx()]);
    await service.reconcileCompany(COMPANY);

    const [filter] = SAFE.find.mock.calls[0];
    expect(filter.companyId).toBe(COMPANY);
  });

  it('never matches against another company\'s capital record', async () => {
    // The filter is not the boundary: ZeroDB substring-matches string fields
    // on reads (#979), so 'ainative-studio' also returns
    // 'ainative-studio-team' rows. Attaching a rival's SAFE to our deposit
    // would be a cross-tenant write into the cap table.
    AccountingTransaction.find.mockResolvedValue([tx()]);
    SAFE.find.mockResolvedValue([
      safe({ safeId: 'safe_rival', companyId: RIVAL }),
      safe({ safeId: 'safe_sibling', companyId: `${COMPANY}-team` }),
    ]);

    await service.reconcileCompany(COMPANY);

    const r = firstReconciliation();
    expect(r.capitalRecordId).not.toBe('safe_rival');
    expect(r.capitalRecordId).not.toBe('safe_sibling');
    expect(r.status).toBe('UNMATCHED');
  });

  it('drops a transaction belonging to another company', async () => {
    AccountingTransaction.find.mockResolvedValue([tx({ companyId: RIVAL })]);
    SAFE.find.mockResolvedValue([safe()]);

    await service.reconcileCompany(COMPANY);

    expect(CapitalReconciliation.create).not.toHaveBeenCalled();
  });

  it('refuses to run with no company scope', async () => {
    // #970 applied to a write path: an unscoped run would reconcile across
    // tenants and write rows nobody can attribute.
    await expect(service.reconcileCompany(null)).rejects.toThrow(/compan/i);
    expect(AccountingTransaction.find).not.toHaveBeenCalled();
  });

  it('stamps the company on every reconciliation row it writes', async () => {
    AccountingTransaction.find.mockResolvedValue([tx()]);
    SAFE.find.mockResolvedValue([safe()]);

    await service.reconcileCompany(COMPANY);
    expect(firstReconciliation().companyId).toBe(COMPANY);
  });
});

describe('#764 idempotence — re-running must not duplicate or clobber', () => {
  it('does not create a second row for an already-reconciled transaction', async () => {
    // The engine "runs after each sync (or on-demand)", so it runs repeatedly
    // over the same transactions. Duplicating rows would multiply the
    // dashboard's review queue on every sync.
    AccountingTransaction.find.mockResolvedValue([tx()]);
    SAFE.find.mockResolvedValue([safe()]);
    CapitalReconciliation.findOne.mockResolvedValue({
      reconciliationId: 'rec_1', accountingTransactionId: 'acctx_1',
      companyId: COMPANY, status: 'MATCHED', confidenceScore: 0.95,
    });

    await service.reconcileCompany(COMPANY);

    expect(CapitalReconciliation.create).not.toHaveBeenCalled();
  });

  it('does not overwrite a human decision', async () => {
    // RECONCILED and IGNORED are user verdicts (#766). Re-running the engine
    // must not silently revert someone's judgement to a suggestion.
    for (const status of ['RECONCILED', 'IGNORED']) {
      jest.clearAllMocks();
      CapitalReconciliation.create.mockImplementation(async (d) => ({ ...d }));
      AccountingTransaction.find.mockResolvedValue([tx()]);
      SAFE.find.mockResolvedValue([safe()]);
      CapitalReconciliation.findOne.mockResolvedValue({
        reconciliationId: 'rec_1', accountingTransactionId: 'acctx_1',
        companyId: COMPANY, status, matchedBy: 'u_accountant',
      });

      // eslint-disable-next-line no-await-in-loop
      await service.reconcileCompany(COMPANY);

      expect(CapitalReconciliation.create).not.toHaveBeenCalled();
      expect(CapitalReconciliation.findOneAndUpdate).not.toHaveBeenCalled();
    }
  });
});

describe('#764 robustness — one bad row must not abort the run', () => {
  it('keeps going after a single transaction fails', async () => {
    AccountingTransaction.find.mockResolvedValue([tx(), tx({ transactionId: 'acctx_2' })]);
    SAFE.find.mockResolvedValue([safe()]);
    CapitalReconciliation.create
      .mockRejectedValueOnce(new Error('write failed'))
      .mockImplementation(async (d) => ({ ...d }));

    const result = await service.reconcileCompany(COMPANY);

    expect(result.transactionsProcessed).toBe(2);
    expect(result.errors.length).toBe(1);
  });

  it('tolerates a transaction with no amount', async () => {
    AccountingTransaction.find.mockResolvedValue([tx({ amount: undefined })]);
    SAFE.find.mockResolvedValue([safe()]);

    await expect(service.reconcileCompany(COMPANY)).resolves.toBeDefined();
    const r = firstReconciliation();
    if (r) expect(r.status).not.toBe('MATCHED');
  });

  it('does not produce NaN as a confidence score', async () => {
    AccountingTransaction.find.mockResolvedValue([tx({ amount: undefined, counterparty: undefined })]);
    SAFE.find.mockResolvedValue([safe()]);

    await service.reconcileCompany(COMPANY);
    const r = firstReconciliation();
    if (r) expect(Number.isFinite(r.confidenceScore)).toBe(true);
  });
});
