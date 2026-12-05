/**
 * Guard for issue #1023 — model/table name drift in databaseAdapter.
 *
 * databaseAdapter._modelToTableName() resolves a model name to a ZeroDB table
 * via `tableNameMap`, falling back to a snake-casing algorithm when the model
 * is absent. The fallback CANNOT produce a plural name, and most tables in this
 * codebase are plural. So every adapter call for an unmapped model targets a
 * table that is not the one the model itself writes to:
 *
 *   _modelToTableName('VestingSchedule') -> 'vesting_schedule'
 *   models/VestingSchedule.js            -> createModel('vesting_schedules')
 *
 * This went unnoticed because two mechanisms hide it. databaseAdapter.create()
 * auto-creates a missing table and retries, so the wrong-named table springs
 * into existence on first write and everything downstream looks consistent —
 * as long as every path uses the same wrong name. And a write matching no rows
 * returns `{ modified_count: 0 }`, which is truthy, so controllers checking
 * `if (!result)` answer 200. The API reports success precisely because nothing
 * happened.
 *
 * WHY THIS GUARD IS STATIC RATHER THAN BEHAVIOURAL
 *
 * Every test that mocks databaseAdapter makes the adapter's own correctness
 * unobservable — the mock answers whatever the fixture says, so no amount of
 * controller testing can notice that a table does not exist. This check reads
 * the two sources of truth directly and compares them, needs no database, and
 * would have caught all 74 at once.
 *
 * LEDGER, NOT ALLOWLIST
 *
 * The 74 existing mismatches are recorded below as a dated debt ledger so this
 * merges green while #1023's migration is still being sequenced. Correcting a
 * mapping means DELETING its line. Any model NOT in the ledger whose adapter
 * table disagrees with its own createModel() table fails immediately, so the
 * ratchet turns one way and new drift cannot be introduced.
 *
 * The ledger is deliberately not a statement that these are acceptable — they
 * are bugs awaiting the data migration #1023 describes, because correcting the
 * map without moving the rows would orphan data already written to the
 * wrong-named tables.
 */

const fs = require('fs');
const path = require('path');

const MODELS_DIR = path.join(__dirname, '..', '..', 'models');

/**
 * Known mismatches as of 2026-11-26, from #1023. Each entry is a BUG, not an
 * approval. Delete a line when that model's mapping is corrected.
 */
const KNOWN_MISMATCHES = new Set([
  'ASC718Expense', 'AccountantQueue', 'AccountingConnection', 'AccountingTransaction',
  'ApiKey', 'BalanceSheet', 'BulkMessage', 'CapitalReconciliation', 'CashFlowStatement',
  'ClerkyConnection', 'ComparableCompany', 'ConvertibleNote', 'CustomReportField',
  'DigitalSignature', 'DilutionCalculation', 'DilutionScenario', 'DocumentAccessModel',
  'DocumentAuditTrail', 'DocumentEmbeddingModel', 'DocumentTemplate', 'EquityPlanModel',
  'FinancialForecast', 'FinancialMetrics', 'FundraisingModel', 'FundraisingRoundModel',
  // 'Investor' REMOVED from this ledger by #1302. The ratchet worked exactly as
  // designed: it failed the moment the mapping was corrected and demanded this
  // line be deleted, rather than quietly re-authorising the old behaviour.
  // The adapter now resolves it to 'stakeholders', which is what
  // models/Investor.js:106 (`createModel('stakeholders', investorSchema)`)
  // actually writes to.
  //
  // Worth recording why this entry mattered more than its one line suggested:
  // the mismatch meant all four `databaseAdapter.find('Investor', ...)` call
  // sites read a table nothing writes and returned NOTHING. So it was also the
  // direct cause of #1080 ("totalRaised: 0 despite real SAFE investments"), and
  // it was MASKING #1302's cross-tenant segmentation leak — correcting this
  // mapping alone would have made that leak live.
  'IncomeStatement', 'InvestorCommunication', 'Invoice', 'KYCAuditLog',
  'KYCVerification', 'MaterialEvent', 'MessageTrigger', 'Migration', 'ModelScenario',
  // 'Payment' REMOVED by #2166: now mapped to 'payments', the table
  // paymentService and models/Payment.js write.
  'PaymentMethod', 'PendingExtraction', 'ReconstructionJob', 'ReportFilter',
  // 'Rule701Disclosure' REMOVED by #2124: models/Rule701Disclosure.js is
  // deleted (zero callers — see that issue). The stale-entry assertion below
  // skips deleted models rather than failing, so this line would have sat here
  // indefinitely describing a file that does not exist; removed so the ledger
  // keeps meaning "these models are genuinely mismatched today".
  'RiskFactors', 'SAFE', 'SAFEConversion', 'SPVDocument',
  // 'ScheduledReport' REMOVED by #2189: models/ScheduledReport.js is deleted
  // (dead report-scheduling subsystem, zero callers), so it declares no table
  // and the stale-entry assertion below would have flagged this line. Removed
  // because the model left, NOT because the mapping was fixed — same shape as
  // #2124's Rule701Disclosure removal above.
  'SPVInvestment', 'SPVInvestor', 'SPVasset', 'SecondaryMarketListing',
  'SecondaryTransaction', 'SecurityAudit', 'Settings', 'StakeholderReport',
  'StripeCustomer', 'Subscription', 'SubscriptionTier', 'TaxCalculator',
  'TransferApproval', 'TransferLog', 'Valuation409A', 'ValuationPartner',
  'VestingSchedule', 'Warrant', 'WaterfallAllocation', 'Webhook', 'admin',
  'documentModel', 'employeeModel', 'financialReport', 'integrationModel',
  'investmentTrackerModel', 'inviteManagementModel', 'invitemanagement',

  // A DISTINCT AND WORSE SUB-CASE: these three are explicitly present in
  // tableNameMap, and the mapping is still wrong. They are not unmapped models
  // falling through the pluralisation gap — someone wrote a mapping that
  // disagrees with the model's own createModel() call:
  //
  //   Activity     mapped 'activities'     but writes to 'audit_logs'
  //   Notification mapped 'notifications'  but writes to 'compliance_events'
  //   ShareClass   mapped 'share_classes'  but writes to 'securities'
  //
  // So correcting the fallback algorithm would not fix these, and anyone
  // reasoning "it's in the map, therefore it's right" would be wrong. Called
  // out separately on #1023.
  'Activity', 'Notification', 'ShareClass'
]);

/** Read each model's own table name straight out of its createModel(...) call. */
function readModelTables() {
  const out = [];
  for (const file of fs.readdirSync(MODELS_DIR)) {
    if (!file.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(MODELS_DIR, file), 'utf8');
    const m = src.match(/createModel\(\s*'([a-z0-9_]+)'/);
    if (!m) continue;
    out.push({ model: file.replace(/\.js$/, ''), table: m[1] });
  }
  return out;
}

describe('model/table name consistency in databaseAdapter (#1023)', () => {
  let adapter;

  beforeAll(() => {
    jest.isolateModules(() => {
      // eslint-disable-next-line global-require
      adapter = require('../../services/databaseAdapter');
    });
  });

  it('finds model files to check, so this guard cannot pass vacuously', () => {
    const models = readModelTables();
    // If the extraction regex or the models directory ever breaks, this guard
    // would silently check nothing and report success — the exact
    // reassurance-shaped failure #1023 is about.
    expect(models.length).toBeGreaterThan(50);
  });

  it('no model outside the #1023 ledger resolves to the wrong table', () => {
    const offenders = [];
    for (const { model, table } of readModelTables()) {
      const resolved = adapter._modelToTableName(model);
      if (resolved !== table && !KNOWN_MISMATCHES.has(model)) {
        offenders.push(`${model}: adapter='${resolved}' but model writes to '${table}'`);
      }
    }

    expect(offenders).toEqual([]);
  });

  it('every ledger entry is still genuinely mismatched, so fixes shrink the ledger', () => {
    // A ratchet has to tighten. If a mapping gets corrected, its ledger line
    // must be deleted, or the ledger would quietly re-authorise a regression.
    const stale = [];
    const models = readModelTables();
    const byName = new Map(models.map((m) => [m.model, m.table]));

    for (const model of KNOWN_MISMATCHES) {
      if (!byName.has(model)) continue; // model deleted; harmless
      if (adapter._modelToTableName(model) === byName.get(model)) {
        stale.push(model);
      }
    }

    expect(stale).toEqual([]);
  });

  it('documents the specific case that led here (#953 / #1023)', () => {
    // VestingSchedule is registered in the BUSINESS-ID map
    // (`VestingSchedule: 'scheduleId'`) but not in tableNameMap — someone
    // registered its id field and not its table, which is the drift in
    // miniature. Asserted so the example stays true or this test tells us.
    expect(adapter._businessIdField('VestingSchedule')).toBe('scheduleId');
    expect(adapter._modelToTableName('VestingSchedule')).toBe('vesting_schedule');
  });
});
