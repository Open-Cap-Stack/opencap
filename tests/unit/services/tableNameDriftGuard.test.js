'use strict';

/**
 * Issue #1023 — the model→table drift guard.
 *
 * WHAT THIS GUARDS
 *
 * There are TWO sources of truth for which ZeroDB table a model lives in:
 *
 *   1. `createModel('<table>')` inside each file in models/ — what the model
 *      itself reads and writes.
 *   2. `databaseAdapter._modelToTableName(name)` — a hand-maintained
 *      `tableNameMap` with a snake-casing fallback for anything absent from
 *      it, used by every `databaseAdapter.find/create/update/delete` call.
 *
 * They disagree for 76 of the 122 models (77 when this guard was written;
 * #1302 fixed Investor -> stakeholders while it was in review). The fallback
 * cannot pluralise, and most tables here are plural:
 *
 *     _modelToTableName('VestingSchedule')  ->  'vesting_schedule'
 *     models/VestingSchedule.js             ->  'vesting_schedules'
 *
 * Some drifts are not pluralisation at all and could never be derived from the
 * model name: `ShareClass` -> `securities`, `Investor` -> `stakeholders`,
 * `Activity` -> `audit_logs`, `Notification` -> `compliance_events`,
 * `SAFE`/`SAFEConversion`/`EquityPlanModel` all -> `securities`.
 *
 * WHY THE DRIFT WAS INVISIBLE, WHICH IS WHY A STATIC GUARD IS THE RIGHT TOOL
 *
 * Two mechanisms hide it:
 *
 *   - `databaseAdapter.create` catches a 404/500 on insert, calls
 *     `createTable`, and retries. So the wrong-named table gets CREATED on
 *     first write and everything looks consistent — as long as every operation
 *     goes through the same wrong name.
 *   - A write against a table with no matching rows returns
 *     `{ modified_count: 0 }`, which is TRUTHY, so a controller checking
 *     `if (!result)` answers 200. The API reports success because nothing
 *     happened.
 *
 * And it is unobservable from the test suite as normally written: every
 * ownership fix that routes through `databaseAdapter` MOCKS it, so the
 * adapter's own table resolution is never exercised. #954's digitalSignature
 * ownership checks were correct and were checking an EMPTY table; none of its
 * 124 tests could have noticed, because the mock answers whatever the fixture
 * says.
 *
 * A static check needs no database, cannot be mocked away, and would have
 * caught all 77 of them at once (76 remain; see the count assertion).
 *
 * WHY THIS TEST DOES NOT DEMAND THE DRIFT BE FIXED
 *
 * Deliberately. Correcting `tableNameMap` is NOT safe on its own: because
 * `create()` auto-created the wrong-named tables, production rows for the
 * reachable models are probably sitting under the wrong name, and repointing
 * the map ORPHANS them — they stop being found and simultaneously stop being
 * listable, so the breakage is invisible to whoever caused it. That is the
 * #1020 api_key/api_keys situation exactly.
 *
 * The gating step is a row count per pair, which must be read with
 * `zerodbService.assertRealQuery` (#1082) or a swallowed 404 reads as
 * "both empty, nothing to migrate, safe to ship" — the false clean zero that
 * nearly shipped a wrong migration once already. I attempted that count and
 * could not get it: the available ZeroDB token returns 401 AUTH_REQUIRED.
 *
 * So this test freezes the CURRENT drift as an enumerated, in-repo exception
 * list and fails on anything new. That:
 *
 *   - makes an invisible 76-way drift visible and reviewable;
 *   - stops a 77th from being added silently;
 *   - turns the exception list into the migration worklist, so progress is
 *     measured by lines REMOVED from it;
 *   - makes the eventual map correction verifiable rather than hopeful.
 *
 * TO FIX A PAIR: count both tables (with assertRealQuery), migrate or repoint
 * as the counts dictate, then delete its line from KNOWN_DRIFT below. Removing
 * a line without doing the migration will not fail this test — it will fail
 * production, which is why the count is the gate and not this file.
 */

const fs = require('fs');
const path = require('path');

jest.unmock('../../../services/databaseAdapter');

const MODELS_DIR = path.join(__dirname, '../../../models');

/**
 * The 76 model→table pairs that disagree as of this test being written, each
 * mapped to the table `databaseAdapter` currently resolves it to.
 *
 * Read as: "`<model>`'s own createModel says one thing, the adapter says
 * `<value>`, and nobody has yet counted the rows to decide which wins."
 *
 * NOT a list of things that are fine. A list of things that are known-wrong
 * and blocked on a read-only row count.
 */
const KNOWN_DRIFT = {
  // --- plain pluralisation failures: the fallback cannot add an 's' ---
  ASC718Expense: 'asc718expense',
  AccountantQueue: 'accountant_queue',
  AccountingConnection: 'accounting_connection',
  AccountingTransaction: 'accounting_transaction',
  BulkMessage: 'bulk_message',
  CapitalReconciliation: 'capital_reconciliation',
  ClerkyConnection: 'clerky_connection',
  ComparableCompany: 'comparable_company',
  ConvertibleNote: 'convertible_note',
  CustomReportField: 'custom_report_field',
  DigitalSignature: 'digital_signature',
  DilutionCalculation: 'dilution_calculation',
  DilutionScenario: 'dilution_scenario',
  DocumentAuditTrail: 'document_audit_trail',
  DocumentTemplate: 'document_template',
  FundraisingModel: 'fundraising_model',
  InvestorCommunication: 'investor_communication',
  Invoice: 'invoice',
  KYCAuditLog: 'kyc_audit_log',
  KYCVerification: 'kyc_verification',
  MaterialEvent: 'material_event',
  MessageTrigger: 'message_trigger',
  ModelScenario: 'model_scenario',
  PaymentMethod: 'payment_method',
  PendingExtraction: 'pending_extraction',
  ReconstructionJob: 'reconstruction_job',
  ReportFilter: 'report_filter',
  // 'Rule701Disclosure' REMOVED by #2124: models/Rule701Disclosure.js is
  // deleted, so it declares no table and the stale-entry assertion below
  // demanded this line go. Removed because the model left, NOT because the
  // mapping was fixed — if the model ever returns via revert, its drift
  // (adapter 'rule701disclosure' vs declared 'rule701_disclosures') returns too.
  SPVDocument: 'spv_document',
  SPVInvestment: 'spv_investment',
  SPVInvestor: 'spv_investor',
  // 'ScheduledReport' REMOVED by #2189: models/ScheduledReport.js is deleted
  // (dead report-scheduling subsystem), so it declares no table. Removed
  // because the model left, NOT because the mapping was fixed — if it ever
  // returns via revert, its drift returns too. Same shape as #2124 above.
  SecondaryMarketListing: 'secondary_market_listing',
  SecondaryTransaction: 'secondary_transaction',
  StakeholderReport: 'stakeholder_report',
  StripeCustomer: 'stripe_customer',
  Subscription: 'subscription',
  SubscriptionTier: 'subscription_tier',
  TransferApproval: 'transfer_approval',
  TransferLog: 'transfer_log',
  VestingSchedule: 'vesting_schedule',
  Warrant: 'warrant',
  WaterfallAllocation: 'waterfall_allocation',
  Webhook: 'webhook',
  admin: 'admin',

  // --- casing/acronym failures on top of pluralisation ---
  SPVasset: 'sp_vasset',
  Valuation409A: 'valuation409a',

  // --- CREDENTIAL SPLIT. Highest urgency of anything in this list. ---
  // partnerApiService reaches ApiKey through the adapter (13 call sites) and
  // lands on `api_key`; apiKeyController uses zerodbService directly with a
  // literal 'api_keys'. Two disjoint credential stores: partner keys are
  // invisible to listApiKeys and CANNOT BE REVOKED, while validateApiKey
  // still authenticates them. An operator told a key was revoked keeps a live
  // credential. Tracked as its own remediation on #1020.
  ApiKey: 'api_key',

  // --- SHARED TABLES: several models intentionally co-habit one table, which
  // no name-derivation algorithm could ever produce. Also the subject of
  // #1026 (share classes split across share_classes and securities).
  SAFE: 'safe',
  SAFEConversion: 'safe_conversion',
  EquityPlanModel: 'equity_plan_model',
  ShareClass: 'share_classes',
  ValuationPartner: 'valuation_partner',
  CashFlowStatement: 'cash_flow_statement',
  FinancialMetrics: 'financial_metrics',
  financialReport: 'financial_report',

  // --- RENAMES: the declared table is a different concept entirely, so a
  // migration here is a semantic decision and not a mechanical move.
  Activity: 'activities',            // model declares audit_logs
  SecurityAudit: 'security_audit',   // model declares audit_logs
  Notification: 'notifications',     // model declares compliance_events
  // Investor -> stakeholders was here and has been REMOVED: #1302 (commit
  // 7cb5a908, "reach the table investors live in") mapped it correctly while
  // this guard was in review. That is the guard working as designed and is
  // worth leaving a note about — the stale-entry assertion failed with
  // "Investor: now resolves correctly — remove from KNOWN_DRIFT", which is how
  // a landed migration is supposed to announce itself here.
  RiskFactors: 'risk_factors',       // model declares company_risk_profiles
  Settings: 'settings',              // model declares user_settings
  TaxCalculator: 'tax_calculator',   // model declares tax_calculations
  FinancialForecast: 'financial_forecast',       // declares forecasts
  FundraisingRoundModel: 'fundraising_round_model', // declares fundraising_rounds
  DocumentAccessModel: 'document_access_model',  // declares document_access
  DocumentEmbeddingModel: 'document_embedding_model', // declares document_embeddings
  documentModel: 'document_model',   // declares documents
  employeeModel: 'employee_model',   // declares employees
  inviteManagementModel: 'invite_management_model', // declares invite_management
  invitemanagement: 'invitemanagement',             // declares invite_management

  // --- RESOLVES TO `companies`, which is almost certainly a latent bug of its
  // own: three unrelated models declare the companies table. Flagged rather
  // than touched; needs the same count before anything moves.
  Migration: 'migration',
  integrationModel: 'integration_model',
  investmentTrackerModel: 'investment_tracker_model',
};

/**
 * The authoritative table for each model, read out of its own
 * `createModel(...)` call. Derived rather than hand-listed, because a
 * hand-maintained second copy of this mapping IS the defect being guarded.
 */
const declaredTables = () => {
  const out = new Map();
  for (const file of fs.readdirSync(MODELS_DIR)) {
    if (!file.endsWith('.js')) continue;
    const raw = fs.readFileSync(path.join(MODELS_DIR, file), 'utf8');

    /**
     * Issue #1590: strip COMMENTS before scanning.
     *
     * This matched the first `createModel('...')`-shaped string anywhere in
     * the file, comments included. `models/BoardResolution.js:34` discusses
     * this very guard and writes `createModel('…')` with a horizontal-ellipsis
     * placeholder — so the scanner read the ellipsis as the declared table and
     * reported `board_resolution != …`, a mismatch that does not exist. The
     * model and the adapter agree; the guard was wrong.
     *
     * That made the suite RED on clean main, which is the worst state for a
     * drift guard: it trains everyone to skip the file, so the next REAL drift
     * lands in a suite nobody reads. The same trap bit a source-level
     * assertion in #1306, where a fix's own doc comment quoted the broken line
     * it had replaced.
     *
     * Block comments are replaced with equivalent newlines rather than removed
     * outright, so any future line-number reporting stays accurate.
     */
    const src = raw
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/(^|[^:])\/\/.*$/gm, '$1');

    const matches = [...src.matchAll(/createModel\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    if (matches.length === 0) continue;
    out.set(file.replace(/\.js$/, ''), matches[0]);
  }
  return out;
};

describe('#1023 — model table names must agree with databaseAdapter', () => {
  let adapter;
  let declared;

  beforeAll(() => {
    adapter = require('../../../services/databaseAdapter');
    declared = declaredTables();
  });

  it('finds the models (guards against the extraction silently matching nothing)', () => {
    // Without this, a change to how models declare their table would make
    // every assertion below vacuously true — the #1355 failure mode.
    expect(declared.size).toBeGreaterThan(100);
    expect(declared.get('VestingSchedule')).toBe('vesting_schedules');
    expect(declared.get('ApiKey')).toBe('api_keys');
  });

  it('no NEW drift: every disagreement is in the documented exception list', () => {
    const unexpected = [];
    for (const [model, declaredTable] of declared) {
      const resolved = adapter._modelToTableName(model);
      if (resolved === declaredTable) continue;
      if (KNOWN_DRIFT[model] === resolved) continue;  // known, awaiting counts
      unexpected.push(
        `  ${model}: adapter says '${resolved}', the model declares '${declaredTable}'`
      );
    }

    expect(unexpected.join('\n')).toBe('');
    // If this failed for you: databaseAdapter._modelToTableName disagrees with
    // the table your model's createModel() declares. The adapter's snake-case
    // fallback CANNOT pluralise, so an unmapped plural table always drifts.
    // Add your model to tableNameMap in services/databaseAdapter.js. Do NOT
    // add it to KNOWN_DRIFT — that list is a migration backlog for pre-existing
    // breakage, not a place to park new breakage. See #1023.
  });

  it('the exception list has no stale entries (a fixed pair must be removed)', () => {
    // Keeps the backlog honest in the other direction: once a pair is
    // genuinely fixed, its line must go, so the list's length is a real
    // measure of remaining work rather than drifting into fiction.
    const stale = [];
    for (const [model, staleResolved] of Object.entries(KNOWN_DRIFT)) {
      if (!declared.has(model)) {
        stale.push(`  ${model}: no longer declares a table — remove from KNOWN_DRIFT`);
        continue;
      }
      const resolved = adapter._modelToTableName(model);
      if (resolved === declared.get(model)) {
        stale.push(`  ${model}: now resolves correctly — remove from KNOWN_DRIFT`);
      } else if (resolved !== staleResolved) {
        stale.push(
          `  ${model}: now resolves to '${resolved}', not the recorded ` +
          `'${staleResolved}' — re-check and update KNOWN_DRIFT`
        );
      }
    }

    expect(stale.join('\n')).toBe('');
  });

  it('records the drift count, so shrinking it is visible in the diff', () => {
    // A bare number someone has to consciously edit. Dropping it is the
    // smallest possible signal that a migration actually landed.
    const drifted = [...declared].filter(
      ([model, table]) => adapter._modelToTableName(model) !== table
    );

    // 77 when this guard was written; 76 after #1302 fixed Investor while it
    // was in review. Each decrement should correspond to a landed migration.
    // 75 after #2166 mapped Payment -> payments (no adapter writer existed, so
    // nothing needed migrating).
    // 74 after #2124 DELETED models/Rule701Disclosure.js. This decrement is
    // NOT a landed migration — the drift left with the model rather than with
    // a fix. Recorded distinctly so the count is not misread as #1023 progress.
    // 73 after #2189 DELETED models/ScheduledReport.js (dead report-scheduling
    // subsystem). Same shape as the #2124 decrement — the drift left with the
    // model, not with a migration.
    // 71 after #1945 mapped BalanceSheet and IncomeStatement: a real migration.
    expect(drifted).toHaveLength(71);
  });

  it('#1590: the scanner reads declarations, not comments', () => {
    /**
     * The regression test for #1590, which made this suite RED on clean main.
     *
     * `models/BoardResolution.js:34` discusses this very guard and writes
     * `createModel('…')` with a horizontal-ellipsis placeholder. The scanner
     * matched that comment first and reported `board_resolution != …` — a
     * mismatch that does not exist, since the model and the adapter agree.
     *
     * Asserted on BoardResolution specifically because it is the one file
     * where comment-stripping changes the answer today (verified by running
     * the extraction with and without stripping across all of models/: exactly
     * one file differed). A generic "no scanned name is an ellipsis" check
     * would pass for the wrong reason the moment that comment is reworded.
     */
    expect(declared.get('BoardResolution')).toBe('board_resolution');
    expect(adapter._modelToTableName('BoardResolution')).toBe('board_resolution');
  });

  it('#1590: no scanned table name looks like prose', () => {
    // A second, broader net: a table name is snake_case identifier-ish. If the
    // scanner ever picks up commentary again — from any model — this fails
    // before it can be mistaken for real drift.
    for (const [model, table] of declared) {
      expect(table).toMatch(/^[a-z0-9_]+$/);
      expect(table.length).toBeGreaterThan(1);
      // Guard the specific failure shape: a placeholder rather than a name.
      expect(model && table).not.toMatch(/[…\u2026]/);
    }
  });

  it('names the credential split explicitly, since it is the urgent one', () => {
    // ApiKey is in KNOWN_DRIFT with the other 76, which understates it. This
    // asserts the specific split so that fixing it cannot be mistaken for a
    // pluralisation tidy-up: partner keys are currently unrevocable.
    expect(adapter._modelToTableName('ApiKey')).toBe('api_key');
    expect(declared.get('ApiKey')).toBe('api_keys');

    const controller = fs.readFileSync(
      path.join(__dirname, '../../../controllers/apiKeyController.js'), 'utf8'
    );
    // The controller reads the PLURAL table directly via zerodbService, which
    // is the other half of the split.
    expect(controller).toMatch(/['"]api_keys['"]/);
  });

  it('every mapped model in tableNameMap agrees with its own declaration', () => {
    // The map's EXISTING entries should be right even while the fallback's
    // victims wait on counts. This is the half of the problem that is safe to
    // assert strictly, and it passing is what makes the map trustworthy as the
    // migration target.
    const wrong = [];
    for (const [model, declaredTable] of declared) {
      if (KNOWN_DRIFT[model]) continue;
      expect(typeof adapter._modelToTableName(model)).toBe('string');
      if (adapter._modelToTableName(model) !== declaredTable) {
        wrong.push(`  ${model}: ${adapter._modelToTableName(model)} != ${declaredTable}`);
      }
    }
    expect(wrong.join('\n')).toBe('');
  });
});
