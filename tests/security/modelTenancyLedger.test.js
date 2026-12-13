'use strict';

/**
 * Issue #1188 — a zero-primitives grep cannot tell "missing check" from
 * "nothing to check"
 *
 * THE AMBIGUITY, AND WHY IT CAUSES TWO OPPOSITE WRONG FIXES
 *
 * A file-level grep for ownership primitives returning zero reads as "the check
 * is missing — add one". But it cannot distinguish:
 *
 *   - the check IS missing (rows carry tenancy; add it) — #1065, #1074, #1085,
 *     #1156 were all this, and were fixed;
 *   - there is NOTHING to check against (the model declares no tenancy field) —
 *     #1073, #1044, #1159, which could not be fixed as filed.
 *
 * In the second case, adding `isCompanyScopeSatisfied` denies EVERY row to
 * EVERY caller, because tenancy is indeterminable per #970. Right default,
 * wrong outcome: a leak becomes a total outage. That is #1007's
 * taxDocumentController/SPV.js trap reached from the other direction, and the
 * failing direction is not visible in the diff — a fix agent sees the suite go
 * green against untenanted fixtures and ships a denial.
 *
 * WHAT THIS FILE IS
 *
 * The ledger #1188 asks for: "a triage pass that labels each of the 39 as
 * platform-level / parent-scoped / needs-a-column, recorded as a ledger so the
 * answer is looked up rather than rediscovered."
 *
 * It is a TEST rather than a doc because a doc drifts silently. Here, a model
 * that gains or loses a tenancy field, or a new untenanted model, fails the
 * build with the question it needs answered — so the classification cannot
 * quietly go stale, and nobody re-does the investigation that has now cost
 * three issues.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *
 * It does not add a single scoping check. #1188 is explicit that "the
 * classification is a product decision per table, not a mechanical sweep", and
 * that the list "is NOT a backlog of 39 fixes". Classifying is the deliverable;
 * acting on NEEDS_COLUMN entries is per-table work gated on backfill, which is
 * itself gated on #1082 (a row count from zerodbService cannot be trusted —
 * demonstrated on #1020, where a doubled /api/v1 plus a swallowed 404 produced
 * `rows=0` that read as "table is empty").
 *
 * COUNT CORRECTION
 *
 * #1188 reported 39. Measured now: 34. Five were fixed between filing and now,
 * which is itself the argument for pinning this in a test instead of prose.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');

const MODELS_DIR = path.resolve(__dirname, '..', '..', 'models');

/** The #970 tenancy aliases, in the order resourceCompanyId consults them. */
const TENANCY_ALIASES = [
  'companyId',
  'company_id',
  'ownerCompany',
  'ownerCompanyId',
  'ParentCompanyID',
  'parentCompanyId',
];

/**
 * PLATFORM — the record is genuinely not per-company. A company filter here is
 * WRONG, not missing: adding one denies every row to every caller.
 *
 * Each entry is the one-line note #1188 asked for ("which is what would have
 * saved three investigations").
 */
const PLATFORM = {
  SubscriptionPlan: 'catalogue of plans offered to all tenants',
  SubscriptionTier: 'catalogue of tiers offered to all tenants',
  ValuationMethods: 'reference list of 409A methodologies',
  ValuationAssumptions: 'reference defaults for valuation inputs',
  ComparableCompany: 'public-market comparables, shared reference data',
  Migration: 'schema migration bookkeeping, not tenant data',
  admin: 'platform operators; see #1319 — this CRUD writes to an unprovisioned table',
  IntegrationMarketplaceItem: 'marketplace catalogue; per-tenant INSTALLS are scoped separately (#1213)',
  CustomReportField: 'field definitions available to every tenant',
  ReportFilter: 'filter definitions available to every tenant',
  TermsAcceptance: 'a person accepting a legal document; keyed by user_id, never by company',
};

/**
 * PARENT_SCOPED — tenancy is reachable through a named parent record. The
 * correct guard resolves the parent and checks ITS company; a direct company
 * filter on these rows matches nothing.
 *
 * The three already fixed this way are marked with the issue that did it, as
 * precedent a future fixer can copy rather than re-derive.
 */
const PARENT_SCOPED = {
  TenderSubmission: 'via its tender offer (fixed this way in #934)',
  SPVInvestment: 'via its SPV (fixed this way in #883)',
  DocumentVersion: 'via its document (fixed this way in #899)',
  SPVInvestor: 'via its SPV',
  SPVasset: 'via its SPV',
  SPVAssetModel: 'via its SPV',
  DocumentAccessModel: 'via the document being accessed',
  DocumentEmbeddingModel: 'via the embedded document',
  KYCAuditLog: 'via the KYC verification it records',
  KYCVerification: 'via the investor/stakeholder verified',
  TransferApproval: 'via the transfer being approved',
  TransferLog: 'via the transfer it records',
  WebhookDelivery: 'via its webhook subscription',
  WebhookEvent: 'via its webhook subscription',
  // 'ReportExecution' REMOVED by #2189: models/ReportExecution.js is deleted
  // (dead report-scheduling subsystem). An entry for a model that no longer
  // exists is exactly the stale-ledger shape #1235 warns about, so it is
  // removed rather than left describing a deleted file.
  ComplianceCheck: 'via the entity checked',
  AccountantQueue: 'via the queued item',
  Communication: 'via the recipient stakeholder',
  employeeModel: 'via the employing company record',
  inviteManagementModel: 'via the inviting company',
  invitemanagement: 'duplicate of inviteManagementModel over invite_management',
  EquityPlanModel: 'isolates itself with _type on read; see #1398 for the securities collision',
  TaxCalculator: 'schema NOW declares companyId (added by #1146) — listed for history only',
};

/**
 * NESTED — a FIFTH category, which this ledger surfaced rather than inherited.
 *
 * #1188's triage has three buckets and its comment adds a fourth (two schemas
 * over one table). `DocumentAuditTrail` is none of them: it IS tenanted, per
 * row, but the field lives at `metadata.companyId` — NESTED, so a top-level
 * alias scan cannot see it and reports the model as untenanted.
 *
 * That is the most dangerous shape for #1188's stated purpose. A grep says "no
 * tenancy field", which per the issue's own reasoning points a fixer at
 * PLATFORM or PARENT_SCOPED — and the correct answer is that the check belongs
 * there and simply needs to read one level down. Guess PLATFORM and the
 * compliance trail goes unscoped; guess PARENT_SCOPED and you invent a parent
 * lookup for a field already on the row.
 *
 * Confirmed while fixing #1260: `documentAuditMiddleware.buildMetadata` sets
 * `companyId: resolveTargetCompanyId(req)` and `logAuditEntry` falls back to
 * `req.user.companyId`, so every real row records its company. #1214's
 * `scopeEntriesToCompany` is the correct guard, and it lifts the nested value
 * out precisely because `isCompanyScopeSatisfied` cannot be handed the raw row
 * — it would find no tenancy under any alias and correctly deny everything.
 */
const NESTED = {
  DocumentAuditTrail:
    'tenanted at metadata.companyId (nested) — guard with '
    + 'DocumentAuditService.scopeEntriesToCompany, never a top-level filter (#1214/#1260)',
};

/**
 * NEEDS_COLUMN — rows that should be tenanted and are not. Real debt. Each is
 * filed, because #1188 is clear these are per-table product decisions plus a
 * backfill, not a sweep.
 */
const NEEDS_COLUMN = {
  Activity: 'audit_logs: auditLogService writes companyId on activity rows; see #1188',
  SecurityAudit: 'audit_logs: security rows carry NO queryable key — write-only via the API (#1188)',
  // Notification's entry is REMOVED: #1379 paid that debt down. The model now
  // declares `companyId` and, more importantly, both writers actually set it —
  // controllers/Notification.js::createNotification pins it from the token,
  // and services/triggerEngineService.js::dispatchInAppNotification takes it
  // from trigger.companyId. So notification rows are genuinely tenanted, not
  // merely filtered on by readers that matched nothing.
  //
  // The "GAINED a tenancy field" assertion below is what caught this entry
  // going stale the moment the schema changed — the ratchet working as
  // designed, rather than silently continuing to excuse a fixed model.
  documentModel: 'documents: second schema over the table Document owns',
  integrationModel: 'declares companies; a second schema over the companies table',
  investmentTrackerModel: 'declares companies; a second schema over the companies table',
};

function loadModels() {
  const out = [];
  for (const file of fs.readdirSync(MODELS_DIR)) {
    if (!file.endsWith('.js')) continue;
    let mod;
    try {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      mod = require(path.join(MODELS_DIR, file));
    } catch (err) {
      continue;
    }
    if (!mod || !mod.schema || !mod.tableName) continue;
    const fields = Object.keys(mod.schema);
    if (!fields.length) continue;
    out.push({
      name: path.basename(file, '.js'),
      table: mod.tableName,
      fields,
      tenancy: TENANCY_ALIASES.filter((a) => fields.includes(a)),
    });
  }
  return out;
}

describe('Issue #1188: every untenanted model is classified', () => {
  let models;
  let untenanted;

  beforeAll(() => {
    models = loadModels();
    untenanted = models.filter((m) => m.tenancy.length === 0);
  });

  it('inspects essentially every model', () => {
    const total = fs.readdirSync(MODELS_DIR).filter((f) => f.endsWith('.js')).length;
    // eslint-disable-next-line no-console
    console.log(
      `[#1188] ${models.length}/${total} models expose a schema + table; `
      + `${untenanted.length} declare no tenancy field under any #970 alias`
    );
    expect(models.length).toBeGreaterThan(total * 0.8);
  });

  it('classifies EVERY untenanted model, so no future fixer has to guess', () => {
    // The core assertion. A new untenanted model, or one that LOSES its
    // tenancy field, lands here with the question it needs answered — instead
    // of becoming a fourth issue that costs a full investigation to reach
    // "cannot fix as filed".
    const unclassified = untenanted
      .filter((m) => !PLATFORM[m.name] && !PARENT_SCOPED[m.name]
        && !NEEDS_COLUMN[m.name] && !NESTED[m.name])
      .map((m) => `${m.name} (table: ${m.table})`)
      .sort();

    if (unclassified.length) {
      // eslint-disable-next-line no-console
      console.error(
        `\n${unclassified.length} model(s) declare NO tenancy field and are not classified:\n  `
        + unclassified.join('\n  ')
        + '\n\nDo NOT simply add a company check — if the rows carry no tenancy, '
        + 'isCompanyScopeSatisfied denies every row to every caller (#970), '
        + 'turning a suspected leak into a total outage (#1007).\n\n'
        + 'FIRST check whether tenancy is NESTED (e.g. metadata.companyId), '
        + 'because a top-level alias scan cannot see it and will report a '
        + 'correctly-tenanted model as untenanted — that is how DocumentAuditTrail '
        + 'reached this list. Then classify into one of:\n'
        + '  NESTED       tenancy exists, one level down; lift it out and compare\n'
        + '  PLATFORM     genuinely not per-company; a filter here is WRONG\n'
        + '  PARENT_SCOPED tenancy via a named parent; resolve the parent\n'
        + '  NEEDS_COLUMN real debt; file it rather than patching blind\n'
        + 'with a one-line reason.\n'
      );
    }

    expect(unclassified).toEqual([]);
  });

  it('fails when a classified model has since GAINED a tenancy field', () => {
    // The ledger must not keep stale entries, for the reason #1235 gives about
    // companyScopingRouteGuard: an excuse that outlives its subject silently
    // keeps authorising the thing it was meant to retire. TaxCalculator is the
    // live example — #1146 added its companyId, so it is annotated as history
    // rather than left implying the field is still absent.
    const byName = new Map(models.map((m) => [m.name, m]));
    const stale = [];

    for (const name of [...Object.keys(PLATFORM), ...Object.keys(NEEDS_COLUMN)]) {
      const m = byName.get(name);
      if (m && m.tenancy.length) {
        stale.push(`${name} now declares ${m.tenancy.join('/')} — reclassify or remove`);
      }
    }

    if (stale.length) {
      // eslint-disable-next-line no-console
      console.error(`\nStale ledger entr(ies):\n  ${stale.join('\n  ')}\n`);
    }

    expect(stale).toEqual([]);
  });

  it('records which tables carry MORE THAN ONE schema', () => {
    // #1188's fourth category: two schemas over one table with disjoint key
    // sets, where rows are not merely unscoped but unreachable through the API
    // that nominally owns the table. audit_logs and securities are the
    // confirmed cases; securities is filed as #1398 (five schemas, three
    // carrying companyId, none filtering _type).
    const byTable = {};
    for (const m of models) {
      (byTable[m.table] = byTable[m.table] || []).push(m.name);
    }
    const shared = Object.entries(byTable).filter(([, ms]) => ms.length > 1);

    // eslint-disable-next-line no-console
    console.log(
      `[#1188] ${shared.length} table(s) declared by more than one model:\n  `
      + shared.map(([t, ms]) => `${t} <- ${ms.join(', ')}`).join('\n  ')
    );

    // Reported, not asserted to zero: several are legitimate (financial_reports
    // is deliberately one table per statement type). The value is visibility —
    // a new collision shows up in the log rather than being discovered by a
    // read returning another schema's rows.
    expect(shared.length).toBeGreaterThan(0);
  });

  it('pins the two confirmed shared-table collisions so they cannot vanish silently', () => {
    const byTable = {};
    for (const m of models) {
      (byTable[m.table] = byTable[m.table] || []).push(m.name);
    }

    // audit_logs: Activity writes companyId, SecurityAudit writes none, so a
    // company filter there returns activity rows and silently drops every
    // security event.
    expect(byTable.audit_logs).toEqual(expect.arrayContaining(['Activity', 'SecurityAudit']));

    // securities: see #1398. ShareClass/SAFE/SAFEConversion all carry companyId
    // and none filters _type, so findByCompany returns all three kinds.
    expect(byTable.securities).toEqual(
      expect.arrayContaining(['ShareClass', 'SAFE', 'SAFEConversion', 'EquityPlanModel'])
    );
  });

  it('reports the ledger split so remaining debt is visible', () => {
    const counts = {
      platform: Object.keys(PLATFORM).length,
      parentScoped: Object.keys(PARENT_SCOPED).length,
      needsColumn: Object.keys(NEEDS_COLUMN).length,
    };
    // eslint-disable-next-line no-console
    console.log(
      `[#1188] ledger: ${counts.platform} platform-level, `
      + `${counts.parentScoped} parent-scoped, ${counts.needsColumn} needing a column. `
      + 'Only the last group is debt; the first two are answers, not backlog.'
    );
    expect(counts.platform + counts.parentScoped + counts.needsColumn)
      .toBeGreaterThanOrEqual(untenanted.length);
  });
});
