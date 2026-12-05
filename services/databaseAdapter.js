/**
 * Database Abstraction Layer
 *
 * ZeroDB-only implementation for OpenCap Stack.
 * Provides unified interface for database operations using ZeroDB.
 *
 * Includes metrics collection and consistent error handling.
 */

const zerodbService = require('./zerodbService');
const { COMPANY_ID_ALIASES } = require('../middleware/companyScope');

/**
 * Issue #1033: the filter keys that carry a row's tenancy.
 *
 * Sourced from companyScope's COMPANY_ID_ALIASES rather than retyped, so the
 * detector automatically covers any alias added there later — the whole point
 * of #970 having found these spellings in production data. `company_id` is
 * included explicitly because the adapter also sees ZeroDB-native snake_case
 * filters that never pass through the middleware layer.
 *
 * Safe from a require cycle: middleware/companyScope.js imports nothing from
 * this file (verified — it requires no services at all).
 */
const TENANCY_FILTER_KEYS = Array.from(new Set([
  ...COMPANY_ID_ALIASES,
  'company_id',
]));

/**
 * Issue #1023: the model names that are allowed to reach `_modelToTableName`'s
 * snake-casing fallback.
 *
 * ## Why this list exists
 *
 * The fallback cannot pluralise, and most tables here are plural, so an UNMAPPED
 * model resolves to a table its own code never uses (`VestingSchedule` ->
 * `vesting_schedule`, model declares `vesting_schedules`). `create()` then
 * auto-creates that wrong-named table on first write, so the break is silent —
 * writes land, reads find them, as long as every path uses the same wrong name.
 * That mechanism is how the 73-pair drift backlog in
 * `tests/unit/services/tableNameDriftGuard.test.js` accumulated unseen.
 *
 * The static drift guard freezes the EXISTING backlog and fails on a 74th
 * entry in the map vs. a model's declaration. It cannot stop the RUNTIME
 * mechanism: a brand-new model nobody maps still falls through and still mints a
 * phantom table. This set closes that — `_modelToTableName` throws for any name
 * NOT in `tableNameMap` and NOT grandfathered here, so a future unmapped model
 * fails fast at the first call instead of silently addressing the wrong table.
 *
 * ## What it is and is not
 *
 * It is the enumerated set of model names that reach the fallback TODAY —
 * derived from both `models/*.js` declarations AND live
 * `databaseAdapter.<method>('Name', …)` call sites (several caller names, e.g.
 * `Employee`/`BatchJob`/`RiskAlert`, have no identically-named model file, so a
 * model-file-only list would have thrown on them and taken down live paths).
 * Grandfathering them changes NOTHING about where they resolve — the 73-pair
 * drift and its migration (gated on a production row count, #1023) are
 * untouched here.
 *
 * It is NOT a second opinion on where a model lives. It lists model NAMES that
 * fall back, not TABLE names — a table-name list would be the very drift #1023
 * is about. `tests/security/adapterUnmappedModelGuard.test.js` pins this set to
 * exactly `(declared models ∪ adapter callers)` that fall back today, so it
 * cannot rot: finishing a migration (adding a `tableNameMap` entry) removes a
 * name from the fallback and therefore must remove it from this set, and a new
 * unmapped model is absent from the derived set, so parking it here to silence
 * the throw is a conscious edit a reviewer sees rather than a default.
 *
 * TO ADD A NEW MODEL: add it to `tableNameMap` with the table its own
 * `createModel(...)` declares. Do NOT add it here — this list only shrinks.
 */
const FALLBACK_ALLOWED_MODELS = new Set([
  'ASC718Expense', 'AccountantQueue', 'AccountingConnection',
  'AccountingTransaction', 'Admin', 'ApiKey', 'BalanceSheet', 'BatchJob',
  'BoardMeeting', 'BoardMember', 'BoardResolution', 'BulkMessage',
  'BulkReportJob', 'CapitalReconciliation', 'CashFlowStatement',
  'ClerkyConnection', 'ComparableCompany', 'ConvertibleNote',
  'CustomReportField', 'DigitalSignature', 'DilutionCalculation',
  'DilutionScenario', 'DocumentAccessModel', 'DocumentAuditTrail',
  'DocumentEmbeddingModel', 'DocumentTemplate', 'EmailTracking', 'Employee',
  'EquityPlanModel', 'ExchangeRate', 'FinancialForecast', 'FinancialMetrics',
  'Form3921', 'FundraisingModel', 'FundraisingRoundModel', 'GeneratedReport',
  'IncomeStatement', 'IndustryBenchmark', 'InvestorCommunication',
  'InvestorRights', 'Invoice', 'KYCAuditLog', 'KYCVerification',
  'MaterialEvent', 'MessageTrigger', 'Migration', 'ModelScenario',
  'PaymentMethod', 'PendingExtraction', 'PreferredTerms', 'ReconstructionJob',
  'ReportCategory', 'ReportFilter', 'ReportShare', 'ReportTemplate',
  'RiskAlert', 'RiskFactors', 'SAFE', 'SAFEConversion', 'SPVDocument',
  'SPVInvestment', 'SPVInvestor', 'SPVTimeline', 'SPVasset',
  'SecondaryMarketListing', 'SecondaryTransaction', 'SecurityAudit', 'Settings',
  'StakeholderReport', 'StripeCustomer', 'Subscription', 'SubscriptionTier',
  'TaxCalculator', 'TransferApproval', 'TransferLog', 'TriggerHistory',
  'Valuation409A', 'ValuationAssumptions', 'ValuationMethods',
  'ValuationPartner', 'VestingSchedule', 'Warrant', 'WaterfallAllocation',
  'Webhook', 'admin', 'documentModel', 'employeeModel', 'financialReport',
  'integrationModel', 'investmentTrackerModel', 'inviteManagementModel',
  'invitemanagement',
]);

/**
 * Issue #1082: mark an empty result as a FAILED query rather than "no rows".
 *
 * This duplicates zerodbService.markQueryFailed deliberately rather than
 * calling through to it. tests/setup.js replaces the whole zerodbService
 * module with a hand-written object literal, so `zerodbService.markQueryFailed`
 * is `undefined` under the global test mock — calling it would raise
 * `TypeError: ... is not a function` from inside the core data-access layer, on
 * the error path, where it would be least expected and hardest to attribute.
 * A local definition cannot be removed by a mock.
 *
 * Properties are NON-ENUMERABLE so `Array.isArray`, `.length`, iteration,
 * spread and `.map` are all unchanged and `JSON.stringify` does not serialise
 * the marker into any API response — the array contract the ~150 call sites
 * rely on is preserved exactly.
 */
const markQueryFailed = (rows, errorCode, tableName) => {
  const marked = Array.isArray(rows) ? rows : [];
  const hidden = (key, value) => Object.defineProperty(marked, key, {
    value,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  hidden('queryFailed', true);
  hidden('error', errorCode);
  hidden('tableName', tableName);
  return marked;
};

class DatabaseAdapter {
  constructor() {
    this.metrics = {
      zerodb: { responseTime: [], errorCount: 0, successCount: 0 }
    };
    this.initialized = false;
  }

  /**
   * Get the current migration mode (always ZeroDB-only)
   * @returns {string} Always returns 'zerodb-only'
   */
  getMigrationMode() {
    return 'zerodb-only';
  }

  /**
   * Check if MongoDB is required (always false for ZeroDB-only)
   * @returns {boolean} Always returns false
   */
  isMongoDBRequired() {
    return false;
  }

  /**
   * Initialize database connections
   * @param {string} zerodbToken - JWT token for ZeroDB authentication
   */
  async initialize(zerodbToken) {
    try {
      if (!zerodbToken) {
        throw new Error('ZeroDB token required');
      }
      await zerodbService.initialize(zerodbToken);
      this.initialized = true;
      console.log('DatabaseAdapter initialized with ZeroDB');
    } catch (error) {
      console.error('Failed to initialize DatabaseAdapter:', error);
      throw error;
    }
  }

  /**
   * Create a new document
   * @param {string} modelName - Name of the model
   * @param {Object} data - Document data
   * @returns {Object} Created document
   */
  async create(modelName, data) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);

      // Issue #1604: seed the optimistic-locking version, which this path
      // never did — `grep -c "__v" services/databaseAdapter.js` returned 0 for
      // the lifetime of the file and nothing noticed, because an absence has
      // no failing test.
      //
      // WHY IT MATTERS. #1550 made `ZeroDBModel.updateOne`'s locking fail
      // CLOSED on a row with no `__v`, treating it as version 0 and
      // backfilling on the write. But that heals a row on its FIRST guarded
      // write, not retroactively — so every row that has never had a guarded
      // write still carries one unprotected window, and #1550's own suite says
      // so ("the honest limit: the FIRST guarded write is still unprotected").
      //
      // The two creation paths disagreed about whose job the version was:
      // `ZeroDBModel.create` sets `__v: 0` (ZeroDBModel.js:308); this one set
      // nothing. Four models that take guarded writes are created through HERE
      // — BoardResolution, EquityPlan, Termination, VestingSchedule — so their
      // tables really do hold versionless rows. `securities` is the awkward
      // one: SAFE and SAFEConversion are model-created, but EquityPlan writes
      // the same table through this path, so one table holds a mix.
      //
      // WHY SEEDING HERE RATHER THAN ONLY BACKFILLING. A backfill alone is a
      // snapshot of a moving target — every new adapter-created row would
      // reopen the window for itself the moment the migration finished.
      // Seeding on create makes the eventual backfill a one-time catch-up on a
      // shrinking set. The backfill is deliberately NOT part of this change: it
      // needs the row count #1409 is blocked on, and a migration whose effect
      // cannot be measured is the guessed repair #1365 warns against.
      //
      // `...data` comes AFTER `__v: 0` — the same precedence
      // `ZeroDBModel.create` uses — so a migration or import replaying a row at
      // a known version can still say so. Silently resetting it to 0 would
      // make the guard compare against the wrong baseline.
      // Issue #1676: seed the timestamps too — the THIRD field this path never
      // wrote, after #1604's `__v` and #1661's `_id`. `ZeroDBModel.create` sets
      // `createdAt`; this one did not, so the two creation paths disagreed.
      //
      // WHY IT MATTERS. `undefined < date` and `undefined >= date` are both
      // false, so an adapter-created row was not merely ordered oddly in a
      // date-bounded read — it was ABSENT from the result set. Measured on the
      // remote branch: `find({ createdAt: { $lt: tomorrow } })` matched 0 of 1.
      //
      // The sharpest consequence was services/emailTrackingService.js's
      // retention sweep, filtering `{ createdAt: { $lt: cutoffDate } }` over
      // rows this path created with `queuedAt` and no `createdAt`. It matched
      // zero rows, always: `email_tracking` grew without bound and the
      // retention behaviour the function exists to provide did not happen. A
      // retention policy that silently retains everything is worse than none,
      // because it is believed.
      //
      // `...data` comes AFTER the defaults — the same precedence #1604 chose
      // for `__v` and for the same reason: an import or migration replaying a
      // row at a known timestamp must still be able to say so, and silently
      // overwriting it would corrupt the history being imported.
      //
      // ISO strings rather than Date objects: row_data is serialised to JSON,
      // and the string form is what the existing comparisons are written
      // against.
      //
      // Deliberately NOT backfilling existing rows. That needs the row count
      // #1409 is blocked on, and a `createdAt` for a row that never had one is
      // not reconstructable — a guessed timestamp on a retention-policy field
      // is worse than an absent one. Left as #1676 part (2), a human call.
      const nowIso = new Date().toISOString();
      const doc = { __v: 0, createdAt: nowIso, updatedAt: nowIso, ...(data || {}) };

      let result;
      try {
        result = await zerodbService.insertRow(tableName, doc);
      } catch (insertErr) {
        // If table doesn't exist, create it and retry
        if (insertErr.message && (insertErr.message.includes('404') || insertErr.message.includes('not found') || insertErr.message.includes('500'))) {
          try {
            await zerodbService.createTable(tableName, {});
          } catch { /* table may already exist */ }
          // Issue #1604: the retry writes `doc` too. Passing `data` here would
          // leave exactly one branch unversioned — and it is the branch taken
          // whenever a table is auto-created, i.e. the FIRST row in a new
          // table, which is the worst one to miss.
          result = await zerodbService.insertRow(tableName, doc);
        } else {
          throw insertErr;
        }
      }
      this._recordMetric(Date.now() - startTime, true);

      // Unwrap: { data: [{ row_id, row_data }] } → flat object
      const rows = result?.data || result?.rows || [];
      if (Array.isArray(rows) && rows.length > 0) {
        const item = rows[0];
        if (item.row_data) {
          return { ...item.row_data, row_id: item.row_id };
        }
        return item;
      }
      return result;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB create error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Find documents by query
   * @param {string} modelName - Name of the model
   * @param {Object} query - Query object
   * @param {Object} options - Query options (limit, sort, etc.)
   * @returns {Array} Found documents
   */
  async find(modelName, query = {}, options = {}) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);
      const result = await this._findInZeroDB(tableName, query, options);
      this._recordMetric(Date.now() - startTime, true);
      return result;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB find error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Find a single document by query
   * @param {string} modelName - Name of the model
   * @param {Object} query - Query object
   * @param {Object} options - Query options (select, etc.)
   * @returns {Object} Found document
   */
  async findOne(modelName, query = {}, options = {}) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);
      const results = await this._findInZeroDB(tableName, query, { limit: 1, ...options });
      this._recordMetric(Date.now() - startTime, true);
      return results && results.length > 0 ? results[0] : null;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB findOne error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Issue #964: the business-id field for models whose API-facing identifier is
   * NOT the internal row id.
   *
   * These services generate a human-readable, prefixed id (TERM-2026-1234,
   * WF-XXXXXXXX, SIG-XXXXXXXX…), return it to the client as the record's
   * primary identifier, document it as such, and then pass it straight back
   * into findById — which only ever matched `_id` or `row_id`. Neither column
   * holds the business id, so every single-record read/write through the
   * documented identifier 404'd for EVERY caller, regardless of role or
   * company. Functional break, not a security gap. Recurred independently at
   * least 5 times (#469, #829, #844, #961, #963).
   *
   * Resolving it here fixes the whole family at once, rather than adding a
   * bespoke resolver to each of the ~12 affected callers — and it leaves the
   * callers that ALREADY resolve correctly (equityGrantController's
   * resolveGrantId, safeController's updateOne({ safeId })) working unchanged,
   * because this is only consulted after `_id` and `row_id` both miss.
   */
  _businessIdField(modelName) {
    const map = {
      Termination: 'terminationId',
      WaterfallAnalysis: 'analysisId',
      DigitalSignature: 'signatureId',
      InvestorRights: 'rightId',
      TenderOffer: 'offerId',
      TenderSubmission: 'submissionId',
      Subscription: 'subscriptionId',
      SubscriptionPlan: 'planId',
      VestingSchedule: 'scheduleId',
      TaxDocument: 'documentId',
      Activity: 'activityId',
      Notification: 'notificationId',
      InvestorCommunication: 'communicationId',
      BulkMessage: 'messageId',
      EmailTracking: 'trackingId',
      ReportTemplate: 'templateId',
      ReportCategory: 'categoryId',
      // #964 added ReportTemplate and ReportCategory but not ReportShare, so
      // reportLibraryService.revokeShare — the third findByIdAndUpdate caller
      // in that same file — was still unreachable (issue #961).
      ReportShare: 'shareId',
      EquityGrant: 'grantId',
      SAFE: 'safeId',
      // #1200: the same fixed-list gap, two models further on. Both mint a
      // prefixed id (TMPL-…, DV-…), return it to the client as THE identifier,
      // then pass it straight back into findById* — so every single-record op
      // in documentTemplateService (get/update/delete/generate/preview/clone)
      // and documentVersionService (get/compare/restore/delete/publish)
      // resolved to null for every caller, regardless of role or company.
      // ReportTemplate (TPL-) and DocumentTemplate (TMPL-) are distinct models
      // that happen to share the field name.
      DocumentTemplate: 'templateId',
      DocumentVersion: 'versionId',
      // #1696: the same fixed-list gap again, a model further on.
      // `equityPlanReportService.createReport` mints
      // `RPT-XXXXXXXX-XXXXXXXX`, returns it to the client as the record's
      // identifier, and `exportReport` already uses it as the download
      // filename — but `GET /:id`, `DELETE /:id` and `GET /:id/export` all
      // resolve through `findById`, which without this entry 404'd on the very
      // id the API advertises. Reproduced, not inferred.
      //
      // The field name collides with nothing here: ReportTemplate (TPL-) and
      // DocumentTemplate (TMPL-) share `templateId`; this is a separate model
      // with its own field, and `_modelToTableName` resolves it to
      // `equity_plan_reports`.
      EquityPlanReport: 'reportId',
      // #1748: sixth recurrence, and the first one caused BY a fix rather than
      // by an omission. #1642 reordered `webhookService`'s resolvers to put the
      // business id first, citing "the one `_resolveById` can look up" — but
      // `Webhook` was not in this map, so it could not. The id resolved to
      // `null`, which since #1452 means "matched nothing", turning what had
      // been a loud #818 throw into a silent no-op across 12 write sites.
      //
      // Two entries because `WebhookDelivery` has its OWN id (`deliveryId`)
      // and ALSO carries its parent's `webhookId`. Mapping it to `webhookId`
      // would resolve a delivery row by its parent and update the wrong
      // record — the hazard `webhookService`'s two separate resolvers exist to
      // avoid, and it must not be re-introduced here.
      //
      // These entries fix a DISJOINT set of call sites from the resolver
      // reorder: five handlers (`updateWebhook`, `rotateSecret`,
      // `pauseWebhook`, `resumeWebhook`, `deleteWebhook`) take the id straight
      // from `req.params.id`, so there is no row to read a `row_id` off and
      // only a map entry can resolve them.
      Webhook: 'webhookId',
      WebhookDelivery: 'deliveryId',
      // #1748 Finding 2 — the same fixed-list gap in more models, all with
      // raw-param write sites, resolving to `null` (the SILENT "matched
      // nothing" variant since #1452, not the loud #818 throw).
      //
      // #2189: `ScheduledReport: 'scheduleId'` and `ReportExecution:
      // 'executionId'` lived here, for that family's report-scheduling models.
      // That whole subsystem (controller, service, both models, tests) was dead
      // code — no route, no job, no caller — and has been deleted, so its two
      // business-id map entries are removed with it. If report scheduling ever
      // returns via revert, these entries return with the models they map.
      //
      // The two secondary-market models: 3 updates each, all raw params.
      // `SecondaryTransaction` writes settlement and completion state; a
      // silent no-op there leaves a share transfer recorded as still pending
      // after it completed.
      //
      // `SecondaryMarketListing` carries `transactionId` only NESTED inside its
      // `completedTransactions` array, never as a top-level field (checked —
      // otherwise this entry could resolve a listing by a transaction's id).
      SecondaryTransaction: 'transactionId',
      SecondaryMarketListing: 'listingId',
      // #1748 Finding 2, part 3. `MessageTrigger` is the only model in this
      // family whose route is MOUNTED (app.js:1234 ->
      // /api/v1/message-triggers), so unlike every entry above it this one was
      // reachable in production rather than latent.
      //
      // models/MessageTrigger.js:137 mints `trg_${uuid}`, `createTrigger`
      // returns the row so the client holds that id, and all NINE `:id`
      // handlers resolve through `resolveOwnedTrigger` ->
      // `findById('MessageTrigger', req.params.id)`. Without this entry every
      // one of them — get, update, delete, activate, deactivate, test,
      // history, fire — answered 404 on the only id the API hands out:
      //
      //   findOne({ triggerId: 'trg_…' })  -> the row     <- filter position
      //   findById('trg_…')                -> null
      //   GET|PUT|DELETE /:id              -> 404 "Trigger not found"
      //
      // This is the LOUD #1200/#1696 class, not the silent class above:
      // `resolveOwnedTrigger` (#1102) resolves before every write and returns
      // early on null, so nothing was mis-reported as success. The one silent
      // site is triggerEngineService.js:687, whose own comment reads
      // "`triggerId` is the business id — databaseAdapter._resolveById can look
      // it up" — it could not, so the lastFiredAt/fireCount bookkeeping after a
      // fire resolved to null and was swallowed by that site's catch. Finding
      // 1's shape again: a fix written against a map entry nobody added.
      //
      // `triggerId` is this model's OWN id and its only one — the schema
      // declares `triggerId` and `companyId` and nothing else ending in `Id`,
      // so there is no parent id here to collide on. The neighbouring
      // `ScheduledTrigger` DOES carry both its own `scheduleId` (`sched_…` /
      // `delay_…`) and its parent's `triggerId`, which is the WebhookDelivery
      // hazard live in triggerEngineService — but it is a separate table
      // (`scheduled_triggers`) and is deliberately NOT mapped, because all five
      // of its write sites already pass `rowKey(scheduled)`.
      MessageTrigger: 'triggerId',
      // #1736 item 11: seventh recurrence of this fixed-list gap.
      //
      // `models/IntegrationMarketplaceItem.create` mints `INT-<ts>-<rand>`,
      // declares it `unique: true`, exposes `findByIntegrationId`, and the
      // marketplace listing returns the field to clients as the record's
      // identifier. `POST /:id/install` then feeds that id to `findById` —
      // which without this entry tried `_id` (absent in production per #1661),
      // then `row_id` (a different value), then the business-id leg (unmapped,
      // so `null`). Installing by the id the API advertises therefore failed
      // with `NOT_FOUND`, for every caller and every role.
      //
      // The field name collides with nothing here: `InstalledIntegration`
      // carries `integrationId` too, but as a FOREIGN key to this table, and it
      // is deliberately NOT mapped — mapping a child by its parent's id is the
      // `WebhookDelivery` hazard recorded above, and would let
      // `findById('InstalledIntegration', 'INT-…')` return an arbitrary
      // tenant's installation row. `InstalledIntegration` has no raw-param
      // `findById*` site to fix anyway: all five of its handlers resolve
      // through `findInstallation`/`rowKey` as of #1736.
      //
      // This entry alone does NOT close #1736. It fixes the `_resolveById`
      // direction only; the four post-install handlers read in FILTER position
      // via `findOne({ integrationId })`, which bypasses this map entirely
      // (`findOne` at :253 passes its query straight through). That read/write
      // asymmetry is the one #1748 documented for `ScheduledReport`. The filter
      // half is fixed in integrationMarketplaceService's `findInstallation`, and
      // both halves are load-bearing — each has a test that fails without it.
      IntegrationMarketplaceItem: 'integrationId',
      // #1748 follow-up: `models/Investor.js` mints `inv_<uuid>` and the
      // investor API returns that `investorId` to clients, but without this
      // entry `findById('Investor', 'inv_…')` resolved to null and every
      // `/investors/:id` handler answered 404 on the only id it hands out.
      //
      // Held back until #1894, deliberately: `Investor` shares the
      // `stakeholders` table with `Stakeholder` (#1626), so a new resolution
      // path into that table needed a row-type check in front of it. That is
      // now `resolveInvestorRow` (controllers/investorController.js), which
      // type-checks with `isInvestorRow` and tenancy-checks before any read or
      // write. Independently, this lookup can only return a row whose
      // `investorId` equals the id, and `isInvestorRow` keys on that field's
      // presence, which `Stakeholder` never writes, so it cannot surface a
      // stakeholder row in the first place.
      //
      // `investorId` is the model's OWN id (`required`, `unique`). It is not a
      // parent key carried by a child row, so the `WebhookDelivery` hazard does
      // not apply. Pinned by tests/security/investorBusinessIdResolution.test.js.
      Investor: 'investorId',
      // #2173: `POST /board-resolutions` mints `RES-XXXXXXXX` and returns it,
      // opencap-frontend's CastVoteModal (#438) votes by it, and the vote
      // handler's own comment said `resolveOwnedBoardRecord` resolved it — but
      // with no entry here every `/board-resolutions/:id` handler (GET, vote,
      // PUT, DELETE) answered 404 on it in production. A ninth recurrence of
      // this fixed-list gap, hidden because the route suite mocked `findById`.
      //
      // `resolutionId` is the model's OWN id and `board_resolution` holds only
      // resolutions, so the `WebhookDelivery` parent-key hazard does not apply.
      // Tenancy is unchanged: every caller resolves through
      // `resolveOwnedBoardRecord`, which runs `assertCompanyOwnership` on the
      // row whichever id found it. Pinned by
      // tests/security/boardResolutionBusinessIdRoutes.test.js.
      BoardResolution: 'resolutionId',
      // NOT ADDED, deliberately: `Invoice`. Its only two sites pass
      // `billingRowKey(existing)` — an already-resolved row key, not a raw
      // `INV-` — so there is no call site a map entry would fix. This is the
      // false-positive class #1748's own ledger flags for `BulkMessage`: the
      // detector cannot tell `findByIdAndUpdate('X', rowKey(row))` from
      // `findByIdAndUpdate('X', req.params.id)`, so every candidate needs the
      // per-call-site check rather than an entry added on the ledger's word.
      //
      // NOT ADDED: `ApiKey`. That is the partner-API-key store, escalated to an
      // operator under #1020/#1023.
      //
      // NOT CHANGED HERE: four of the models above resolve to SINGULAR table
      // names — `scheduled_report`, `secondary_transaction`,
      // `secondary_market_listing` and `message_trigger` — from
      // `_modelToTableName`'s pluralisation fallback, while the models declare
      // the PLURAL forms. That split is #1023's subject and is blocked on an
      // escalated credential. The two bugs are independent: a map entry does
      // not fix the table split, and fixing the split would not make `RS-` or
      // `trg_` resolvable. Do not "fix" it as a side effect of touching this
      // map.
      //
      // `ReportExecution` is NOT in that list — it has an explicit
      // `_modelToTableName` entry (`report_executions`) and is already correct,
      // so a future #1023 fix must leave it alone. It was previously named here
      // as singular; corrected after measuring rather than re-copying, since
      // the assertion in tests/security/unmappedBusinessIdWrites.test.js
      // already records the same correction.
      //
      // `message_trigger` is latent for the same reason the others are: nothing
      // outside `models/` ever requires `models/MessageTrigger`, so every
      // production path is adapter-only and self-consistent about which table
      // it reads. That premise is asserted, not assumed, in
      // tests/security/messageTriggerBusinessIdResolution.test.js.
    };
    return map[modelName] || null;
  }

  /**
   * Issue #964: resolve a caller-supplied id to the row's real internal id.
   * Tries `_id`, then `row_id`, then the model's business-id field. Returns the
   * found row, or null.
   */
  async _resolveById(modelName, id, options = {}) {
    const tableName = this._modelToTableName(modelName);

    let results = await this._findInZeroDB(tableName, { _id: id }, { limit: 1, ...options });
    if (results && results.length > 0) return results[0];

    results = await this._findInZeroDB(tableName, { row_id: id }, { limit: 1, ...options });
    if (results && results.length > 0) return results[0];

    const field = this._businessIdField(modelName);
    if (!field) return null;

    results = await this._findInZeroDB(tableName, { [field]: id }, { limit: 1, ...options });
    if (!results || results.length === 0) return null;

    // ZeroDB substring-matches string fields, so confirm an exact match rather
    // than trusting the filter — a prefixed business id is exactly the shape
    // that collides (TERM-2026-1 would match TERM-2026-12).
    const row = results[0];
    return String(row?.[field]) === String(id) ? row : null;
  }

  /**
   * Find document by ID
   * @param {string} modelName - Name of the model
   * @param {string} id - Document ID
   * @param {Object} options - Query options (select, etc.)
   * @returns {Object} Found document
   */
  async findById(modelName, id, options = {}) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      // Issue #964: also resolves the model's business-id field, so a caller
      // passing the id the API returned to them no longer 404s.
      const row = await this._resolveById(modelName, id, options);
      this._recordMetric(Date.now() - startTime, true);
      return row;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB findById error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Update documents by query
   * @param {string} modelName - Name of the model
   * @param {Object} query - Query object
   * @param {Object} update - Update data
   * @param {Object} options - Update options
   * @returns {Object} Update result
   */
  async update(modelName, query, update, options = {}) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);
      const result = await this._updateInZeroDB(tableName, query, update);
      this._recordMetric(Date.now() - startTime, true);
      return result;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB update error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Update a single document by ID and return the updated row.
   *
   * Issue #1452: this used to return ZeroDB's modified-count object
   * (`{ modified_count, matched_count }`) while accepting an `options` argument
   * it ignored entirely — so `{ new: true }` did nothing, and the docstring's
   * "@returns Updated document" described behaviour the function did not have.
   * That claim is a large part of why it survived: 26 controller handlers
   * assigned the result and sent it to the client as the updated record, so a
   * successful update answered 200 with a count object and any client reading a
   * field off the response got undefined.
   *
   * Worse, 12 of those handlers guard with `if (!row) return 404`, which could
   * never fire because a count object is truthy even when `modified_count` is
   * 0 — an update that matched NOTHING reported 200 success. That is the
   * #818/#913 shape: a silent no-op reported as done.
   *
   * Fixed here rather than at 26 call sites (the #984 argument): every caller's
   * existing `const row = await findByIdAndUpdate(...)` becomes correct as
   * written, and the dead 404s start working, instead of 25 near-identical
   * edits with nothing stopping the 27th call site reintroducing it.
   *
   * Safe because NO caller reads a count off THIS method. Every site that
   * inspects `modified_count`/`modifiedCount` gets it from a different one —
   * `zerodbService.updateRows` (accessGroup, accessPolicy, securityIssuance,
   * subscriptionTier), `updateOne` (dilution, fundraiseModel,
   * companyClaimService) or `databaseAdapter.update` (Notification) — none of
   * which this changes. Verified across controllers and services before
   * choosing this over per-site re-reads.
   *
   * Returns the row regardless of whether `{ new: true }` was passed: there is
   * no pre-update snapshot to return instead, and honouring the flag only when
   * present would keep the defect alive for the callers that omit it.
   *
   * @param {string} modelName - Name of the model
   * @param {string} id - Document ID (internal `_id`/`row_id`, or a business id)
   * @param {Object} update - Update data
   * @param {Object} [options] - Accepted for call-site compatibility; the row is
   *   always returned, so `{ new: true }` is the implied and only behaviour.
   * @returns {Object|null} the updated row, or null when nothing matched
   */
  async findByIdAndUpdate(modelName, id, update, options = {}) {
    await this._ensureInitialized();
    // A falsy id (undefined/null/'') must never reach a ZeroDB filter: the
    // post-filter in zerodbService treats an undefined/null filter value as
    // "match everything", which previously let a single bad caller update
    // every row in a table (issue #818).
    if (!id) {
      throw new Error(`findByIdAndUpdate called with no id for model ${modelName}`);
    }

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);

      // Issue #2175: resolve FIRST, for the same reason as findByIdAndDelete
      // below — see the long note there. This path reaches the row endpoint
      // through `updateRows`' #1623 fast path -> `_readModifyWriteRow`, whose
      // opening GET tolerates a 404 (#953) but did NOT tolerate the 422 a
      // non-UUID path segment produces, so a business-id PUT threw out of here
      // too and the controller rendered it as HTTP 400. Same single root cause;
      // found by #2175's suite rather than reported, because the live report
      // only exercised DELETE.
      const row = await this._resolveById(modelName, id);
      const internalId = row?.row_id || row?._id;

      let result = null;
      if (internalId) {
        result = await this._updateInZeroDB(tableName, { row_id: internalId }, update);
        if (!result || result.modified_count === 0) {
          result = await this._updateInZeroDB(tableName, { _id: internalId }, update);
        }
      }

      // The raw-id attempts are KEPT, unconditionally, as the fallback for an
      // id `_resolveById` cannot see. It reads through `/query`, so a store or
      // test double that answers nothing for a bare id filter would otherwise
      // lose the direct path entirely. They are now LAST rather than first,
      // which is the whole fix: a business id reaches them only when nothing
      // resolved, i.e. when there is no row to damage, and `isRowNotFound` in
      // zerodbService now reads the resulting 422 as "no such row" instead of
      // letting it escape as a 500.
      if (!result || result.modified_count === 0) {
        result = await this._updateInZeroDB(tableName, { _id: id }, update);
      }
      if (!result || result.modified_count === 0) {
        result = await this._updateInZeroDB(tableName, { row_id: id }, update);
      }

      this._recordMetric(Date.now() - startTime, true);

      // Issue #1452: nothing matched. Report that as null so a caller's
      // `if (!row) return 404` fires, instead of handing back a truthy count
      // object that made a no-op look like a success.
      if (!result || result.modified_count === 0) {
        return null;
      }

      // Re-read and return the row the caller actually asked for. A re-read
      // rather than merging `update` onto a snapshot: the stored row is the
      // only thing that reflects operator semantics ($set/$inc/$push are
      // applied inside zerodbService), server-side defaults, and any
      // concurrent write that landed alongside this one.
      return await this.findById(modelName, id);
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB findByIdAndUpdate error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Delete documents by query
   * @param {string} modelName - Name of the model
   * @param {Object} query - Query object
   * @returns {Object} Delete result
   */
  async delete(modelName, query) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);
      const result = await this._deleteInZeroDB(tableName, query);
      this._recordMetric(Date.now() - startTime, true);
      return result;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB delete error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Delete document by ID
   * @param {string} modelName - Name of the model
   * @param {string} id - Document ID
   * @returns {Object} Deleted document
   */
  async findByIdAndDelete(modelName, id) {
    await this._ensureInitialized();
    // A falsy id (undefined/null/'') must never reach a ZeroDB filter: the
    // post-filter in zerodbService treats an undefined/null filter value as
    // "match everything", which previously let a single bad caller delete
    // every row in a table (issue #818, a real production data-loss
    // incident). Fail loudly instead of silently deleting everything.
    if (!id) {
      throw new Error(`findByIdAndDelete called with no id for model ${modelName}`);
    }

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);

      // Issue #2175: RESOLVE FIRST, then delete by the resolved row's internal
      // key. This used to go the other way round — `{ _id: id }`, then
      // `{ row_id: id }`, and only then #964's business-id resolution — which
      // made the business-id leg DEAD CODE and answered HTTP 500.
      //
      // Measured live (production, backend a380455b, 2026-12-02):
      //   DELETE /board-resolutions/<row_id>      -> 200, deleted
      //   DELETE /board-resolutions/RES-CCDF6BF2  -> 500 "Request failed with
      //                                              status code 422", row kept
      //
      // Why the old order could not work: `zerodbService.deleteRows` takes the
      // #1623 fast path whenever the filter carries a `row_id` key, and that
      // path issues `DELETE /tables/<t>/rows/<id>` DIRECTLY. The path segment
      // must be a UUID, so a `RES-`/`INV-` business id gets a 422 — a throw,
      // not a zero count, so it escaped this whole `try` block and the
      // resolution below never ran. The business-id delete has therefore never
      // worked for any model in `_businessIdField` (Investor, Webhook,
      // ScheduledReport, ReportExecution, Secondary*, MessageTrigger,
      // BoardResolution), while GET/PUT/vote on the same ids work since #2174.
      //
      // Resolving first is strictly better than tolerating the 422, for three
      // reasons:
      //   1. No malformed id ever reaches the DESTRUCTIVE endpoint. Tolerating
      //      the error would fire a bad request at the store on every
      //      business-id delete and then recover; not sending it is the fix.
      //   2. `_resolveById` re-checks EXACT equality on the business-id leg
      //      (:540-544), because ZeroDB substring-matches — so `RES-CCDF`
      //      cannot delete `RES-CCDF6BF2`. The old `{ _id: id }` /
      //      `{ row_id: id }` attempts carried no such check.
      //   3. One round trip for the common case instead of two failures first.
      //
      // The raw `_id`/`row_id` attempts are KEPT, unconditionally — just moved
      // AFTER the resolution instead of before it. They are still needed for an
      // id `_resolveById` cannot see: it reads through `/query`, which cannot
      // evaluate a `row_id` term server-side (#1624), so a store or test double
      // that answers nothing for a bare id filter would otherwise lose the
      // direct path. Reordering rather than gating them on the id's SHAPE is
      // deliberate — guessing which strings are row ids would silently stop
      // resolving ids that work today, a worse failure than the one being
      // fixed. Ordering alone is sufficient: a business id now reaches the row
      // endpoint only when nothing resolved, i.e. when there is no row to
      // damage, and `isRowNotFound` reads the 422 as "no such row".
      const row = await this._resolveById(modelName, id);
      const internalId = row?.row_id || row?._id;

      let result = null;
      if (internalId) {
        result = await this._deleteInZeroDB(tableName, { row_id: internalId });
        if (!result || result.deleted_count === 0) {
          result = await this._deleteInZeroDB(tableName, { _id: internalId });
        }
      }
      if (!result || result.deleted_count === 0) {
        result = await this._deleteInZeroDB(tableName, { _id: id });
      }
      if (!result || result.deleted_count === 0) {
        result = await this._deleteInZeroDB(tableName, { row_id: id });
      }

      this._recordMetric(Date.now() - startTime, true);

      // #1452's sibling, found via #953: this returned `result` unconditionally,
      // and a ZeroDB delete response is `{ deleted_count, ... }` — TRUTHY even
      // when nothing was deleted. So every caller's
      //
      //     const row = await databaseAdapter.findByIdAndDelete(M, id);
      //     if (!row) return res.status(404)...
      //
      // could never fire: 24 such call sites across the controllers, each
      // reporting HTTP 200 "deleted" for a delete that matched no row.
      //
      // That is the worse half of the #1142 pair. A false 404 on a real record
      // at least makes the caller retry; a false 200 tells them the record is
      // gone and they stop looking. #1452 fixed exactly this for
      // findByIdAndUpdate and did not reach the delete path.
      //
      // Returning null on a no-op makes those 24 guards work as written, with
      // no call-site changes.
      if (!result || result.deleted_count === 0) {
        return null;
      }

      return result;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB findByIdAndDelete error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Count documents matching query
   * @param {string} modelName - Name of the model
   * @param {Object} query - Query object
   * @returns {number} Count of matching documents
   */
  async count(modelName, query = {}) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);
      const result = await this._countInZeroDB(tableName, query);
      this._recordMetric(Date.now() - startTime, true);
      return result;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB count error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Perform aggregation operations
   * @param {string} modelName - Name of the model
   * @param {Array} pipeline - Aggregation pipeline
   * @returns {Array} Aggregation result
   */
  async aggregate(modelName, pipeline) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);

      // Since ZeroDB may not support MongoDB-style aggregation,
      // we implement basic aggregation manually
      let results = [];

      // Process pipeline stages
      for (const stage of pipeline) {
        if (stage.$match) {
          // $match stage - filter documents
          results = await this._findInZeroDB(tableName, stage.$match, {});
        } else if (stage.$group) {
          // $group stage - group and aggregate
          const groupKey = stage.$group._id;
          const groups = {};

          for (const doc of results) {
            // Get the group key value (handle $fieldName syntax)
            const keyField = groupKey?.startsWith('$') ? groupKey.slice(1) : groupKey;
            const keyValue = keyField ? doc[keyField] : null;

            if (!groups[keyValue]) {
              groups[keyValue] = { _id: keyValue, docs: [] };
            }
            groups[keyValue].docs.push(doc);
          }

          // Apply aggregation operators
          results = Object.values(groups).map(group => {
            const result = { _id: group._id };

            for (const [outputField, operator] of Object.entries(stage.$group)) {
              if (outputField === '_id') continue;

              if (operator.$sum) {
                const sumField = operator.$sum.startsWith('$') ? operator.$sum.slice(1) : operator.$sum;
                result[outputField] = group.docs.reduce((sum, doc) => sum + (doc[sumField] || 0), 0);
              } else if (operator.$avg) {
                const avgField = operator.$avg.startsWith('$') ? operator.$avg.slice(1) : operator.$avg;
                const values = group.docs.map(doc => doc[avgField] || 0);
                result[outputField] = values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0;
              } else if (operator.$count) {
                result[outputField] = group.docs.length;
              } else if (operator.$max) {
                const maxField = operator.$max.startsWith('$') ? operator.$max.slice(1) : operator.$max;
                result[outputField] = Math.max(...group.docs.map(doc => doc[maxField] || 0));
              } else if (operator.$min) {
                const minField = operator.$min.startsWith('$') ? operator.$min.slice(1) : operator.$min;
                result[outputField] = Math.min(...group.docs.map(doc => doc[minField] || 0));
              }
            }

            return result;
          });
        }
      }

      this._recordMetric(Date.now() - startTime, true);
      return results;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB aggregate error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Get metrics for ZeroDB
   * @returns {Object} Metrics data
   */
  getMetrics() {
    const calculateAverage = (arr) => arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;

    return {
      zerodb: {
        averageResponseTime: calculateAverage(this.metrics.zerodb.responseTime),
        errorCount: this.metrics.zerodb.errorCount,
        successCount: this.metrics.zerodb.successCount,
        errorRate: this.metrics.zerodb.successCount > 0
          ? (this.metrics.zerodb.errorCount / (this.metrics.zerodb.errorCount + this.metrics.zerodb.successCount)) * 100
          : 0
      }
    };
  }

  /**
   * Reset metrics
   */
  resetMetrics() {
    this.metrics = {
      zerodb: { responseTime: [], errorCount: 0, successCount: 0 }
    };
  }

  // Private helper methods

  async _ensureInitialized() {
    if (!this.initialized) {
      const token = process.env.AINATIVE_API_TOKEN;
      if (!token) {
        throw new Error('DatabaseAdapter not initialized and AINATIVE_API_TOKEN not set.');
      }
      await this.initialize(token);
    }
  }

  _checkInitialized() {
    if (!this.initialized) {
      throw new Error('DatabaseAdapter not initialized. Call initialize() first.');
    }
  }

  _recordMetric(responseTime, success) {
    if (responseTime > 0) {
      this.metrics.zerodb.responseTime.push(responseTime);
      // Keep only last 1000 measurements to prevent memory issues
      if (this.metrics.zerodb.responseTime.length > 1000) {
        this.metrics.zerodb.responseTime.shift();
      }
    }

    if (success) {
      this.metrics.zerodb.successCount++;
    } else {
      this.metrics.zerodb.errorCount++;
    }
  }

  _modelToTableName(modelName) {
    // Convert model name to ZeroDB table name
    // Convention: lowercase with underscores
    // Handle special cases like "SPV" -> "spv" (not "s_p_v")
    // e.g., "ShareClass" -> "share_classes", "SPVAsset" -> "spv_assets"

    // Special model to table mappings
    const tableNameMap = {
      'SPV': 'spvs',
      'SPVAsset': 'spv_assets',
      'User': 'users',
      'Document': 'documents',
      'Company': 'companies',
      'Stakeholder': 'stakeholders',
      // Issue #1302 (#1023's class, and `Investor` was NOT in #1023's list):
      // models/Investor.js:106 is `createModel('stakeholders', investorSchema)`
      // — investors are stakeholder rows behind a `_type: 'investor'`
      // discriminator, which is why every accessor on that model carries it
      // (findByCompany, findAccredited, findBoardMembers, ...).
      //
      // Without this entry `_modelToTableName('Investor')` fell through to the
      // pluraliser, which does not pluralise, and returned the SINGULAR
      // `investor` — a table nothing writes. So all four
      // `databaseAdapter.find('Investor', ...)` call sites read an empty table
      // and returned nothing:
      //
      //   services/investorCommunicationService.js:70  (segmentation + sends)
      //   services/fundraisingAnalyticsService.js:199  (already passes
      //        companyId AND _type:'investor' — the stakeholders shape — and is
      //        the direct cause of #1080 "totalRaised: 0 despite real SAFEs")
      //   controllers/investorController.js:218, :354
      //
      // Correcting the mapping is what makes those paths return rows at all,
      // and is therefore also what would have made #1302's cross-tenant leak
      // LIVE — which is why the company filter in investorCommunicationService
      // is fixed in the same change rather than after it.
      'Investor': 'stakeholders',
      // Issue #1994 (#1023's class again, and neither of these is in #1023's
      // list of 74 either — the same gap as `Investor` above).
      //
      // `models/integrationModel.js` and `models/investmentTrackerModel.js` are
      // both `createModel('companies', ...)` — two of the FOUR models sharing
      // that physical table behind a `_type` discriminator (#1636; the others
      // are `Company` and `Migration`). Without these entries both fell through
      // to the pluraliser, which does not pluralise, giving the SINGULAR
      // `integration_module` / `investment_tracker` — tables nothing reads,
      // nothing declares in scripts/createZeroDBTables.js, and no model names.
      //
      // The consequence differed from `Investor`'s and is worth stating: there
      // the mapping made real rows unreadable, so endpoints returned empty.
      // Here `POST /api/v1/integration-modules/integration-modules` answered
      // 201 while writing somewhere no reader names — a success response for a
      // row that could never be fetched back.
      //
      // MAPPING ALONE IS NOT THE WHOLE FIX, and must not be mistaken for it.
      // A row landing in `companies` with no `_type` stamp is indistinguishable
      // from a company to every read on that table, so the controllers also
      // have to go through their models (which stamp it) rather than calling
      // the adapter directly. Correcting only this map would move the write
      // from an orphan table into a SHARED one while leaving it unidentifiable
      // — strictly worse. See controllers/integrationController.js.
      'IntegrationModule': 'companies',
      'InvestmentTracker': 'companies',
      // Issue #2166 (#1023's class, one model at a time): `Payment` fell
      // through to the singular `payment`, a table nothing writes, while
      // paymentService and models/Payment.js both write `payments`. So
      // BillingService.getPaymentHistory was always empty. Safe to correct
      // without #1023's migration: no adapter call ever WROTE under this model
      // name (the only adapter callers were getPaymentHistory's find/count),
      // so `payment` holds no app-written rows to orphan.
      'Payment': 'payments',
      'Transaction': 'transactions',
      'Security': 'securities',
      'Valuation': 'valuations',
      'AuditLog': 'audit_logs',
      'ComplianceEvent': 'compliance_events',
      // Issue #1707: 'DocumentFolder' and 'DocumentAccessLog' were declared
      // HERE as well as below among the other Document* models. Both copies
      // mapped to the same table, so the shadowing changed nothing — but this
      // is `_modelToTableName`, which is #1023's subject ("resolves 74 models
      // to the wrong table"). A duplicate key here is a worse trap than in a
      // model file: anyone correcting one entry for a table rename gets no
      // error, no warning and no test failure, and a 50% chance of editing the
      // dead copy — a silent wrong-table read, the #1023/#1026 family.
      // The surviving pair sits beside the other Document* models.
      'UserSettings': 'user_settings',
      'EventAuditLog': 'event_audit_log',
      'Task': 'tasks',
      'Communication': 'communications',
      'Notification': 'notifications',
      'Activity': 'activities',
      'EquityPlan': 'equity_plans',
      'EquityGrant': 'equity_grants',
      'EquityPlanReport': 'equity_plan_reports',
      'ShareClass': 'share_classes',
      'FinancialReport': 'financial_reports',
      // Issue #1945: BalanceSheet and IncomeStatement are stored in the SHARED
      // `financial_reports` table behind a `documentType` discriminator
      // ('balance_sheet' / 'income_statement'), the same way Investor rides
      // `stakeholders` (#1302) above. Without these entries the pluraliser
      // would resolve them to `balance_sheet` / `income_statement` — tables
      // nothing writes — and financialAnalyticsService's ratio-source reads
      // would always come back empty. Callers MUST pass the documentType in the
      // query (financialAnalyticsService._loadRatioInputs does), since this map
      // only selects the table, not the discriminator.
      'BalanceSheet': 'financial_reports',
      'IncomeStatement': 'financial_reports',
      'IntegrationMarketplaceItem': 'integration_marketplace_items',
      'InstalledIntegration': 'installed_integrations',
      'ComplianceCheck': 'compliance_checks',
      'TenderSubmission': 'tender_submissions',
      'TenderOffer': 'tender_offers',
      'Termination': 'terminations',
      'TriggerHistory': 'trigger_history',
      'WebhookDelivery': 'webhook_deliveries',
      'WebhookEvent': 'webhook_events',
      'DataRoom': 'data_rooms',
      'CustomReport': 'custom_reports',
      'BoardApproval': 'board_approvals',
      'TransferRequest': 'transfer_requests',
      'ExerciseRequest': 'exercise_requests',
      'SignatureRequest': 'signature_requests',
      'DocumentEmbedding': 'document_embeddings',
      'DocumentVersion': 'document_versions',
      'DocumentFolder': 'document_folders',
      'DocumentAccessLog': 'document_access_logs',
      'TaxDocument': 'tax_documents',
      'TaxCalculation': 'tax_calculations',
      'TaxWithholding': 'tax_withholdings',
      'ValuationDocument': 'valuation_documents',
      'WaterfallAnalysis': 'waterfall_analyses',
      'InvestorPreference': 'investor_preferences',
      'InvestorCommunicationTemplate': 'investor_communication_templates',
      'SecurityIssuance': 'security_issuances',
      // #2189: 'ReportExecution': 'report_executions' removed — models/
      // ReportExecution.js is deleted with the dead report-scheduling subsystem.
      'ScheduledTrigger': 'scheduled_triggers',
      'PreferredTerms': 'preferred_terms',
      'SubscriptionPlan': 'subscription_plans',
      'EmailTracking': 'email_tracking',
      'Form3921': 'form3921',
      'InviteManagement': 'invite_management',
      'SPVAssetModel': 'spv_asset_models',
      'FundraisingRound': 'fundraising_rounds',
      'EmailTemplate': 'email_templates'
    };

    // Check for direct mapping first
    if (tableNameMap[modelName]) {
      return tableNameMap[modelName];
    }

    // Issue #1023: a model that is neither mapped nor already known to use the
    // fallback is almost certainly a NEW model whose author forgot a
    // `tableNameMap` entry. The snake-casing fallback below cannot pluralise,
    // so it would mint a wrong-named singular table, `create()` would
    // auto-create it on first write, and every read/write would quietly agree
    // on the wrong name — the exact silent mechanism that produced the 73-pair
    // drift backlog. Fail fast and loudly instead, naming the model and the
    // fix, so the mistake is caught at the first call rather than discovered as
    // a 74th drift entry (or an unrevocable second credential store, #1020).
    //
    // The grandfathered names in FALLBACK_ALLOWED_MODELS still take the
    // fallback unchanged — correcting THEIR drift is a data migration gated on
    // a production row count (#1023), not this change. See the set's docblock
    // and tests/security/adapterUnmappedModelGuard.test.js.
    if (!FALLBACK_ALLOWED_MODELS.has(modelName)) {
      const error = new Error(
        `databaseAdapter cannot resolve model '${modelName}' to a known table: `
        + 'it is absent from tableNameMap, and the snake-case fallback cannot '
        + 'reliably pluralise, so it would silently address a mis-named table. '
        + `Add '${modelName}' to tableNameMap in services/databaseAdapter.js, `
        + "mapped to the table its own createModel(...) declares. See #1023."
      );
      error.code = 'UNMAPPED_MODEL_TABLE';
      error.modelName = modelName;
      throw error;
    }

    // Fall back to conversion algorithm that handles consecutive uppercase
    // "SPVAsset" -> handled above, "ShareClass" -> "share_class"
    return modelName
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')  // Handle consecutive uppercase followed by lowercase
      .replace(/([a-z])([A-Z])/g, '$1_$2')        // Handle lowercase followed by uppercase
      .toLowerCase();
  }

  /**
   * Issue #1023: the grandfathered fallback allowlist, exposed read-only for
   * the ratchet in tests/security/adapterUnmappedModelGuard.test.js. Returns a
   * copy so a caller cannot mutate the live set.
   * @returns {string[]}
   */
  _fallbackAllowedModels() {
    return Array.from(FALLBACK_ALLOWED_MODELS);
  }

  // ZeroDB-specific operations

  /**
   * Find documents in ZeroDB
   * @param {string} tableName - Name of the table
   * @param {Object} query - Query filter
   * @param {Object} options - Query options (limit, sort, skip, projection)
   * @returns {Array} Found documents
   */
  /**
   * Issue #978: pull an id clause out of a read filter so it can be resolved
   * client-side, returning the ids wanted and the rest of the filter.
   *
   * WHY THIS IS CLIENT-SIDE RATHER THAN A KEY RENAME
   *
   * #964 fixed the single-record case (findById & friends try `_id`, then
   * `row_id`, then a business-id field). `find()` never got that treatment, so
   * `{ _id: { $in: [...] } }` went to the remote verbatim. Six call sites use
   * that shape for bulk lookups and return nothing.
   *
   * The obvious fix — rewrite the key `_id` -> `row_id` on the wire — is
   * WRONG, because the stored population is mixed:
   *
   *   - `databaseAdapter.create` POSTs its data unchanged and injects no
   *     `_id`, so those rows have only `row_id`. (Confirmed against
   *     production: share_classes rows come back with `row_id` and no `_id`.)
   *   - `models/base/ZeroDBModel.create` sets `_id: this._generateId()` INSIDE
   *     row_data, and 122 models construct themselves through that base class.
   *     Those rows carry a real `_id` whose value differs from their `row_id`.
   *
   * A caller holds whichever kind the endpoint that gave it to them returns,
   * and nothing at the call site knows which. Renaming the key would simply
   * move the breakage from one half of the population to the other.
   *
   * THE SECOND REASON, WHICH IS THE STRONGER ONE
   *
   * Nothing in this codebase verifies that the remote implements `$in` at all.
   * `_normalizeFilterForZeroDB` recurses into it but does not translate it,
   * and #979's exact-match post-filter deliberately skips object-valued keys
   * because string equality cannot decide `{ $in: [...] }`. Per #1260, a filter
   * key the remote does not resolve fails as a silent empty result that is
   * indistinguishable from a correct empty answer — so building on an
   * unverified `$in` would be betting the fix on the very class of unknown
   * that #1260 exists to flag.
   *
   * Resolving ids here is correct whether or not the remote honours `$in` or
   * `_id`, which is why it is done this way despite costing an over-fetch.
   *
   * SAFETY PROPERTY THAT MATTERS MOST
   *
   * `rest` keeps every non-id key. triggerEngineService sends
   * `{ _id: { $in: users }, companyId }` — dropping the tenancy clause along
   * with the id clause would turn a correctness bug into a cross-tenant leak.
   * Only the id key is removed.
   *
   * @param {Object} query
   * @returns {{ids: Array, rest: Object}|null} null when there is no id clause
   */
  _extractIdClause(query) {
    if (!query || typeof query !== 'object') return null;

    // Only `_id` and `row_id` are ours to resolve. A `$in` on any other field
    // (`{ status: { $in: [...] } }`) is a different problem and must be left
    // on the wire — stripping it would silently widen the query.
    const ID_KEYS = ['_id', 'row_id'];
    const key = ID_KEYS.find((k) => Object.prototype.hasOwnProperty.call(query, k));
    if (!key) return null;

    const value = query[key];
    let ids;
    // Issue #1735: ids the caller asked to EXCLUDE. `null` means "no exclusion
    // asked for", distinct from `[]` which means "exclude nobody" — the mirror
    // of `$in: []` meaning "match nothing". Conflating the two would drop
    // every row for a caller who passed an empty exclusion list.
    let excludeIds = null;
    // `bare` distinguishes `{ _id: 'x' }` from `{ _id: { $in: ['x'] } }`. They
    // want the same rows, but only the bare form is already served by
    // _resolveById's #964 chain — see the gate in _findInZeroDB.
    let bare = false;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      // Issue #1735: `$nin` is resolvable here for exactly the reason `$in` is
      // — ZeroDB cannot evaluate an id predicate at all, because `_id` is not
      // in `row_data` and `row_id` is a top-level column the filter does not
      // reach. So BOTH directions have to be applied client-side or neither
      // works.
      //
      // Measured before this change:
      //   { _id: { $in: [a,b,c], $nin: [b] } }  ->  returned a,b,c
      //        the $in was extracted and `delete rest[key]` then discarded the
      //        whole `_id` object, $nin included: the exclusion had NO effect.
      //   { _id: { $nin: [b] } }                ->  returned a,b,c
      //        no $in, so this returned null, the clause was NOT stripped, and
      //        `{_id:{$nin:[...]}}` went to the wire as a row_data filter. No
      //        row has `_id` there, so it matched EVERYTHING rather than
      //        nothing — the exclusion inverted into a no-op rather than
      //        merely failing.
      const hasIn = Array.isArray(value.$in);
      const hasNin = Array.isArray(value.$nin);
      if (!hasIn && !hasNin) return null;  // $gt/$ne/... not ours

      // DELIBERATELY NOT claiming `$ne`. A single-value negation is a
      // different shape, no caller sends one on an id today, and widening this
      // function's reach opportunistically is how it would start mishandling
      // shapes nobody tested. A test pins the refusal.
      if (hasNin) excludeIds = value.$nin;
      // `ids` stays undefined for an exclusion-only clause: there is no
      // positive id list, and inventing an empty one would mean "match
      // nothing" (the `$in: []` short-circuit) instead of "match all but
      // these".
      if (hasIn) ids = value.$in;
    } else if (Array.isArray(value)) {
      ids = value;
    } else if (value === null || value === undefined) {
      return null;  // an unconstrained id key: leave it to the existing paths
    } else {
      ids = [value];  // a bare equality filter has the same defect
      bare = true;
    }

    const rest = { ...query };
    delete rest[key];
    return { ids, excludeIds, rest, bare };
  }

  /**
   * Issue #978: how many rows to fetch when an id clause has been stripped.
   *
   * The wire query is broader than what the caller asked for, so the rows
   * carrying the requested ids may sit past the caller's limit — the same
   * truncation hazard #979's read over-fetch exists for. Ask for at least
   * enough to cover every requested id, with headroom for the unrelated rows
   * the broadened filter also matches.
   */
  _bulkIdWireLimit(idCount, requestedLimit) {
    const needed = Math.max(idCount * 4, 100);
    const base = requestedLimit > 0 ? requestedLimit : 100;
    return Math.min(Math.max(needed, base), 2000);
  }

  /**
   * Issue #1033: warn when a filter's tenancy key carries no value.
   *
   * WHY WARN AND NOT THROW. The issue proposes making the adapter refuse, and
   * notes that needs care because some callers may legitimately rely on
   * undefined-meaning-unfiltered. That caution is correct: a platform-wide
   * read by `super_admin` is a real, intended case, and several services pass
   * `{ companyId }` from a caller that has already decided the read is
   * cross-company. Throwing unmeasured would take working endpoints down and
   * convert a confidentiality bug into an availability one.
   *
   * So this stage DETECTS and RECORDS, naming the table and the key, which
   * turns the open-ended audit #1033 says a static grep cannot do into a
   * runtime inventory. Once the logs show which call sites actually hit it,
   * refusing becomes a safe, informed second step.
   *
   * Deliberately narrow:
   *   - only the tenancy keys (#970's alias list), not every undefined key.
   *     An undefined `status` filter widens a query within one tenant, which
   *     is a correctness bug, not a cross-tenant leak.
   *   - only when the key is PRESENT with an absent value. A filter that never
   *     mentions a company is an explicit unscoped read, which is a different
   *     decision made elsewhere and not this detector's business.
   *   - `null` counts. `{ companyId: null }` serialises to `'{"companyId":null}'`
   *     rather than evaporating, so it does not match every tenant the same
   *     way — but it is equally a scope the caller failed to resolve, and it is
   *     the shape #1146 found, so it is worth the same visibility.
   */
  _warnOnEvaporatingTenancyFilter(tableName, filter) {
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return;

    for (const key of TENANCY_FILTER_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(filter, key)) continue;

      const value = filter[key];
      if (value !== undefined && value !== null && value !== '') continue;

      const rendered = value === undefined ? 'undefined' : JSON.stringify(value);
      // One line per occurrence, with the table and key, so the inventory can
      // be assembled from logs. Deliberately console.warn rather than error:
      // this is not (yet) a failure, and promoting it to error would bury real
      // errors in a codebase that already logs heavily.
      console.warn(
        `[#1033] Unscoped tenancy filter: ${tableName} queried with ` +
        `${key}=${rendered}, which does not constrain the query. ` +
        'If this read is intentionally platform-wide, omit the key; ' +
        'otherwise the caller failed to resolve a company scope.'
      );
      // Count it so a test — and an operator — can assert on frequency rather
      // than scraping stdout.
      this._unscopedTenancyFilterCount =
        (this._unscopedTenancyFilterCount || 0) + 1;
      return; // one warning per query is enough
    }
  }

  async _findInZeroDB(tableName, query, options) {
    const { limit, sort, skip, projection } = options;

    // Issue #978: an id clause on a READ cannot be resolved by the remote, so
    // it is removed from the wire filter and applied here instead. See
    // _extractIdClause for why this is client-side rather than a key rename.
    const rawIdClause = this._extractIdClause(query);

    // Issue #978, and this is the constraint that shapes the whole fix:
    // stripping the id clause must NEVER leave an EMPTY filter on the wire.
    //
    // `findById` calls in here with `{ _id: id }` and nothing else. Removing
    // the id key would send `{}` — the exact "the constraint evaporated and
    // the query now matches every row of every tenant" shape that #1033
    // exists to detect, manufactured deliberately. Even though the rows are
    // filtered client-side afterwards, that would mean pulling an unbounded
    // slice of another tenant's data across the wire to find one row, and the
    // first bug in the client-side filter would become a cross-tenant leak.
    //
    // So an id-only query keeps its original filter and takes the existing
    // paths (#964's `_id` -> `row_id` -> business-id resolution chain in
    // _resolveById, which findById already layers on top of this method). The
    // #978 handling applies only when some OTHER constraint survives to keep
    // the wire query bounded, or when the clause is a multi-id `$in` that no
    // existing path resolves at all.
    // The one shape to leave alone is the BARE id-only filter — `{ _id: id }`
    // or `{ row_id: id }` with nothing else. That is precisely what
    // `_resolveById` sends, twice, as its #964 resolution chain, and it is
    // already correct: it tries `_id`, then `row_id`, then the business-id
    // field. Intercepting it would send `{}` and break that chain.
    //
    // Everything else gets handled here, including a SINGLE-element `$in`:
    // `_resolveById` only ever sends a bare key, so `{ _id: { $in: [one] } }`
    // is resolved by nothing today and is just as dead as the multi-id case.
    const restHasConstraint = rawIdClause && Object.keys(rawIdClause.rest).length > 0;
    const idClause = rawIdClause && (restHasConstraint || !rawIdClause.bare)
      ? rawIdClause
      : null;

    const wireQuery = idClause ? idClause.rest : query;

    // `{ $in: [] }` means "none". Short-circuit, because the wire query with
    // the id clause stripped is BROADER than what the caller asked for — in
    // the empty case there is nothing that could ever match, and sending it
    // would fetch rows only to discard them all.
    //
    // Issue #1735: guarded on `ids` being present. An exclusion-only clause
    // (`{ _id: { $nin: [...] } }`) has no positive id list at all, and an
    // unguarded `.length` here would throw on it. `ids: []` still means
    // "none"; `ids: undefined` means "no positive constraint", which is a
    // query that CAN match and must not be short-circuited.
    if (idClause && Array.isArray(idClause.ids) && idClause.ids.length === 0) return [];

    // Issue #1033: detect a tenancy key whose value evaporates on the wire.
    //
    // `JSON.stringify({ companyId: undefined })` is `'{}'`, so a filter that
    // READS as correctly scoped arrives carrying no constraint and matches
    // every tenant. There is no greppable signature — no guard clause, no
    // fallback literal — which is why #1030's inventory of the
    // `if (companyId)` variant is a floor rather than a ceiling, and why
    // #1028's handler survived three separate passes over the same file.
    //
    // This is the one choke point every adapter read already goes through, so
    // it is measured HERE rather than audited across every call site.
    this._warnOnEvaporatingTenancyFilter(tableName, wireQuery);

    try {
      const result = await zerodbService.queryTable(tableName, {
        filter: wireQuery,
        // Over-fetch when an id clause was stripped: the remote is answering a
        // broader question than the caller asked, so the rows that actually
        // carry the requested ids may sit past the caller's limit. Same
        // reasoning as #979's read over-fetch, for the same reason.
        // Issue #1735: an exclusion-only clause has no `ids`, so size the
        // over-fetch off the exclusion list instead. It still needs one: the
        // wire question is broader than the caller's, so the rows that SURVIVE
        // the exclusion may sit past the caller's limit and would be truncated
        // away before the filter below ever ran.
        limit: idClause
          ? this._bulkIdWireLimit(
            (idClause.ids || idClause.excludeIds || []).length,
            limit
          )
          : limit,
        sort,
        skip,
        projection
      });

      // Unwrap ZeroDB response: { data: [{ row_id, row_data }] } → flat array
      const rawData = result?.data || result?.rows || result || [];
      if (Array.isArray(rawData)) {
        let unwrapped = rawData.map(item => {
          if (item.row_data) {
            return { ...item.row_data, row_id: item.row_id };
          }
          return item;
        });

        // Issue #978: apply the id clause the remote could not. This MUST
        // happen — the wire filter was deliberately broadened by stripping the
        // clause, so skipping this step would hand the caller every row the
        // remaining constraints matched instead of the ids it asked for.
        if (idClause) {
          // Matches either id column, because an adapter row carries `row_id`
          // and a model-created one also carries `_id` (#1714's finding).
          const rowIdentifiers = (row) =>
            [row._id, row.row_id].filter((v) => v !== undefined && v !== null).map(String);

          if (Array.isArray(idClause.ids)) {
            const wanted = new Set(idClause.ids.map((id) => String(id)));
            unwrapped = unwrapped.filter((row) =>
              rowIdentifiers(row).some((id) => wanted.has(id))
            );
          }

          // Issue #1735: apply the exclusion the remote could not, for the
          // same reason as the inclusion above — ZeroDB cannot evaluate an id
          // predicate at all. Applied AFTER the inclusion, so `$in` and `$nin`
          // naming the same id correctly yields nothing rather than letting
          // the `$in` win.
          //
          // A row with NO usable identifier is KEPT rather than excluded: it
          // cannot be proved to be on the exclusion list, and silently
          // dropping unidentifiable rows would make this a row-hiding bug
          // instead of an exclusion. Exclusion must be positive evidence.
          if (Array.isArray(idClause.excludeIds) && idClause.excludeIds.length > 0) {
            const excluded = new Set(idClause.excludeIds.map((id) => String(id)));
            unwrapped = unwrapped.filter(
              (row) => !rowIdentifiers(row).some((id) => excluded.has(id))
            );
          }

          // Truncate back to the caller's limit, undoing the over-fetch.
          if (limit > 0 && unwrapped.length > limit) unwrapped = unwrapped.slice(0, limit);
        }

        // Issue #1082: queryTable now RESOLVES with a marked empty array for a
        // missing table instead of rejecting, so the catch block below never
        // runs for that case. The unwrap+map above would then silently DROP
        // the marker — reintroducing the exact bug at the layer that matters
        // most, since almost every controller reaches ZeroDB through this
        // adapter rather than through zerodbService directly. Propagate it.
        if (result?.queryFailed || rawData?.queryFailed) {
          return markQueryFailed(
            unwrapped,
            result?.error || rawData?.error || 'TABLE_NOT_FOUND',
            tableName
          );
        }
        return unwrapped;
      }
      return rawData;
    } catch (error) {
      // Issue #1082: mark rather than silently coerce, for the same reason as
      // zerodbService.queryTable — an empty array here was indistinguishable
      // from a real empty table, which manufactured false clean results for
      // any audit or migration count. Non-enumerable marker, so the array
      // contract every caller relies on is unchanged.
      //
      // The CONDITION also had to change, and the reason is its own bug.
      // ZeroDB's missing-table body is capitalised:
      //
      //     {"detail": "Not found: /api/v1/projects/P/database/tables/t/query"}
      //
      // but this matcher tested `.includes('not found')` — lower-case, and
      // String.includes is case-sensitive. So `'Not found: ...'.includes('not
      // found')` is FALSE, and the axios message ('Request failed with status
      // code 404') contains no such text either. This branch therefore never
      // matched a real ZeroDB 404: the adapter RETHREW instead of returning
      // empty, meaning the "graceful" handling the comment advertised has
      // never actually run in production.
      //
      // I only found this because the test fixture reproduces the real
      // capitalised body rather than a lower-cased paraphrase — a reminder
      // that a fixture which "looks close enough" can hide the defect.
      //
      // Matching on status 404 is the reliable signal (the status is
      // structured; the prose is not), with the string checks kept
      // case-INSENSITIVELY as a fallback for transports that surface the
      // detail without a status.
      const detail = error.response?.data?.detail;
      const notFoundText = /not found/i;
      if (error.response?.status === 404 ||
          (typeof detail === 'string' && notFoundText.test(detail)) ||
          (typeof error.message === 'string' && notFoundText.test(error.message))) {
        console.warn(
          `[ZeroDB #1082] Table '${tableName}' not found — returning an empty result ` +
          `MARKED as a failed query (result.queryFailed === true). This is NOT evidence ` +
          `that the table is empty.`
        );
        return markQueryFailed([], 'TABLE_NOT_FOUND', tableName);
      }
      throw error;
    }
  }

  /**
   * Update documents in ZeroDB
   * @param {string} tableName - Name of the table
   * @param {Object} query - Query filter
   * @param {Object} update - Update operations
   * @returns {Object} Update result
   */
  async _updateInZeroDB(tableName, query, update) {
    return await zerodbService.updateRows(tableName, {
      filter: query,
      update: update
    });
  }

  /**
   * Delete documents from ZeroDB
   * @param {string} tableName - Name of the table
   * @param {Object} query - Query filter
   * @returns {Object} Delete result
   */
  async _deleteInZeroDB(tableName, query) {
    return await zerodbService.deleteRows(tableName, {
      filter: query
    });
  }

  /**
   * Count documents in ZeroDB
   * @param {string} tableName - Name of the table
   * @param {Object} query - Query filter
   * @returns {number} Count of matching documents
   */
  async _countInZeroDB(tableName, query) {
    // Issue #1033: `count` is the one read entry point that does NOT funnel
    // through _findInZeroDB, so installing the detector there covered `find`,
    // `findOne`, `findById` and `aggregate`'s $match stage — and missed this.
    //
    // The key evaporates here identically: `{ companyId: undefined }`
    // serialises to `'{}'` whether or not `countOnly` is set, so
    // `count(MODEL, { companyId })` with an unresolved companyId counts every
    // tenant's rows. The real callers of that exact shape are the quota reads
    // (billingService's `count('User', { companyId })`, subscriptionService's
    // plan-limit check, bulkMessageController's total), where an unscoped
    // count does not leak row content but DOES report a tenant's usage as the
    // platform-wide total — which is how a tenant gets refused an action for
    // being at a limit they are nowhere near.
    //
    // It also matters for the measurement itself: #1033 gates hard refusal on
    // this runtime inventory, so a blind spot here would make the logs look
    // complete while silently omitting a whole entry point.
    this._warnOnEvaporatingTenancyFilter(tableName, query);

    try {
      const results = await zerodbService.queryTable(tableName, {
        filter: query,
        countOnly: true
      });

      if (typeof results === 'number') return results;

      // Issue #875: a countOnly query resolves to
      //   { total, skip, limit, has_more, filter_summary, execution_time_ms, data }
      // so neither `count` nor `length` exists on it and this always returned 0.
      // That is why GET /notifications reported total:0 / unreadCount:0 while
      // the notifications array held rows. `total` is the real count; the other
      // keys stay as fallbacks for differently-shaped or already-unwrapped
      // responses.
      if (Number.isFinite(results?.total)) return results.total;
      if (Number.isFinite(results?.count)) return results.count;
      if (Array.isArray(results?.data)) return results.data.length;
      if (Number.isFinite(results?.length)) return results.length;
      return 0;
    } catch (error) {
      // Handle table not found gracefully - return 0 count
      if (error.response?.data?.detail?.includes('not found') ||
          error.message?.includes('not found')) {
        console.warn(`Table '${tableName}' not found, returning 0 count`);
        return 0;
      }
      throw error;
    }
  }
}

// Export singleton instance
module.exports = new DatabaseAdapter();
