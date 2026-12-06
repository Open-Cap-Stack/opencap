# PRD: QuickBooks Integration + Capital Reconciliation

**Author:** Toby Morning
**Status:** Implemented (epic #759 complete)
**Created:** 2026-09-15
**Priority:** P1 — Revenue-enabling feature

> **Note on this document.** The original PRD that epic #759's sub-issues and
> source files cite (`Spec: docs/prd/QUICKBOOKS_INTEGRATION_PRD.md §N`) was never
> committed to the repository, leaving every one of those citations dangling.
> This document restores it by reconstructing the spec from the shipped
> implementation (`services/quickbooksService.js`,
> `controllers/quickbooksOAuthController.js`,
> `controllers/quickbooksSyncController.js`,
> `services/capitalReconciliationService.js`,
> `models/AccountingConnection.js`, `models/AccountingTransaction.js`,
> `models/CapitalReconciliation.js`, `routes/v1/quickbooksRoutes.js`,
> `routes/v1/capitalReconciliationRoutes.js`) and the epic's sub-issues
> (#760–#769). Its section numbering is chosen so the `§N` references in those
> file headers resolve to the sections they describe. It follows the structure
> of the sibling `MERCURY_BANKING_INTEGRATION_PRD.md` and describes what is
> actually built (restored under #2251).

---

## 1. Executive Summary

Native QuickBooks Online integration so companies can reconcile accounting
transactions (bank deposits, payments, journal entries) against OpenCap capital
records (SAFEs, convertible notes, equity financings, SPV contributions,
investor contributions).

**Model:** QuickBooks is the **financial ledger**. OpenCap is the **capital and
ownership ledger**. This feature builds the reconciliation layer that keeps the
two in sync, so a founder can see — in one place — how much capital has entered
the bank versus how much is recorded on the cap table, and resolve the
difference.

**Key outcomes:**
- Connect a QuickBooks Online company via OAuth 2.0 (read-only).
- Sync accounting transactions into OpenCap (initial, incremental, manual).
- Suggested matches between transactions and existing capital records, with an
  explanation of *why* each match was suggested.
- Confirm / reject / ignore / manually link matches, all audit-logged.
- Query reconciliation state through the OpenCap agent / MCP layer.

**Out of scope for MVP:** full bookkeeping, automated journal-entry creation,
tax prep, payroll reconciliation, automated accounting corrections, full SPV
accounting, carry calculations, LP statements, 409A automation, and any
write-back to QuickBooks. See [§15](#15-future-considerations).

---

## 2. OAuth Connect Flow, Status & Sync

> Cited by `quickbooksOAuthController.js`, `quickbooksSyncController.js`,
> `quickbooksService.js`, `quickbooksSyncService.js`,
> `accountingTransactionController.js`.

### 2.1 Connection lifecycle

```
Settings → Integrations → "Connect QuickBooks"
      │
      ▼
GET /connect ──redirect──▶ Intuit consent screen
                               │ user authorises
                               ▼
GET /callback ◀──redirect── Intuit (code + realmId + state)
      │  exchange code → tokens, encrypt + store connection
      ▼
"Connected"  ──POST /sync──▶ pull transactions ──▶ reconciliation
```

### 2.2 OAuth 2.0

- **Authorization Code grant.** `/connect` redirects to Intuit's consent screen
  with `client_id`, `response_type=code`, `scope`, `redirect_uri`, and a signed
  `state`. `/callback` exchanges the returned `code` for an access + refresh
  token pair and persists the connection.
- **`redirect_uri` bound at exchange (#1306).** The redirect URI is sent on both
  the consent redirect and the token exchange, so an authorization code cannot be
  redeemed against a different callback.
- **Token model.** Access tokens last ~1 hour; Intuit **rotates the refresh
  token on every refresh** and invalidates the one just used. Refresh and
  persist are therefore a single operation, with the row written **before** the
  new access token is handed back — a dropped persist would permanently break
  the connection. A token within a 5-minute skew of expiry is refreshed up
  front; a 401 mid-flight is handled once as a fallback.
- **One connection per organization.** A reconnect **updates** the existing row
  rather than creating a second, so "which tokens are live?" is never ambiguous.
- **Disconnect** deletes the local connection and makes a best-effort remote
  token revocation; the local delete is the user-visible contract.

### 2.3 Status

`GET /status` returns connection state for the Settings panel: `connected`,
`status`, company name, last-synced timestamp, last sync error, and whether the
server is `configured` at all. "No connection yet" is a normal 200 (so the UI
renders a Connect button), not a 404.

### 2.4 Sync (#763)

`POST /sync` pulls transactions from QuickBooks into `accounting_transactions`:

- **Initial sync** — full historical pull, bounded by a lookback window
  (`QUICKBOOKS_SYNC_LOOKBACK_MONTHS`, default 24).
- **Incremental sync** — only transactions since `last_synced_at`, with the
  floor pulled back by `QUICKBOOKS_SYNC_OVERLAP_MINUTES` (default 60) so a
  transaction posted during the previous sync window is not missed.
- **Manual sync** — a user-triggered "Sync Now".
- **Dedupe** — `external_transaction_id` is unique per connection, so re-syncing
  never creates duplicate rows.
- On completion/failure the connection's `last_synced_at` and `status` are
  updated; a failure surfaces a clear "Sync failed" state for the UI.

---

## 3. Reconciliation Signals

> Cited by `capitalReconciliationService.js` (§3), and by the matching engine
> for the entities it reads.

The transactions worth reconciling are the ones that represent capital movement:

| QuickBooks entity | Why it matters | Posting date field |
|---|---|---|
| Deposit | the primary signal for an incoming investment | `TxnDate` |
| Payment | payments received | `TxnDate` |
| JournalEntry | where equity and SAFE bookings usually land | `TxnDate` |
| Account | chart of accounts (context) | `MetaData.LastUpdatedTime` |
| Vendor | counterparty context | `MetaData.LastUpdatedTime` |
| Customer | investors are often booked as customers | `MetaData.LastUpdatedTime` |

Each entity's posting-date field is centralised so the incremental sync and the
matching engine agree on the date column; a typo there would silently produce an
unfiltered query rather than an error.

---

## 4. Solution Design & Reconciliation Dashboard

> Cited by the dashboard UI issue (#765, §4) and `CapitalReconciliation`.

### 4.1 Architecture Overview

```
+------------------+     OAuth 2.0 (read-only)     +----------------------+
|   OpenCap Stack  | <===========================> |   Intuit QBO API v3  |
|                  |                               |                      |
| quickbooksOAuth  | -- GET /query (entities)   -> |  /v3/company/{realm} |
| Controller       | -- GET /reports/{name}     -> |                      |
| quickbooksService| -- GET /companyinfo        -> |                      |
| quickbooksSync   |                               |                      |
| Service          |                               |                      |
|                  |                               |                      |
| accounting_*     |   capital_reconciliations     |                      |
| (ZeroDB)         | <── capitalReconciliation ──  |                      |
+------------------+        Service                +----------------------+
        │
        ▼
+--------------------------+
|  Frontend                |
|  Capital → Reconciliation|
+--------------------------+
```

### 4.2 Reconciliation dashboard (#765)

A `Capital → Reconciliation` page in the frontend (`opencap-frontend`).

**Summary widget:**

| Metric | Source |
|---|---|
| Capital in QuickBooks | sum of reconcilable transactions |
| Capital recorded in OpenCap | sum of capital records |
| Reconciled | matched + confirmed |
| Unreconciled | unmatched / review-required |
| Difference | QuickBooks − OpenCap |

**Transaction list** — each row: date, QuickBooks description, amount, suggested
investor, suggested OpenCap instrument, match confidence, status, action.

Summary numbers come from `GET /api/v1/capital-reconciliation/summary`; the list
paginates/filters by status. See [§11](#11-ui-states) for the states the UI must
render.

---

## 5. Matching Engine

> Cited by `capitalReconciliationService.js` (§5) and the matching-engine issue
> (#764).

A **deterministic** engine compares `accounting_transactions` against existing
capital records (SAFEs, convertible notes, equity financings, stock purchases,
investor contributions, SPV contributions, investor distributions) and writes
`capital_reconciliations` rows. It runs after each sync or on demand.

### 5.1 Signals and scoring

Three signals contribute to a score in `[0, 1]`:

- **Amount** — a **precondition**. A name-and-date match with the wrong amount
  scores below the floor for any tier above LOW. Matching a $5,000 deposit to a
  $50,000 SAFE is the dangerous case, so amount gates everything.
- **Entity** — exact vs approximate investor/counterparty name match.
- **Date** — exact, or "nearby" within a configurable day tolerance (a wire
  often posts a few days after the instrument's recorded date).

Weights sum so that all three strong signals clear the HIGH floor, any two clear
MEDIUM, and one alone does not.

### 5.2 Confidence tiers

| Tier | Condition | Result status |
|---|---|---|
| **High** | exact amount + entity match + date within tolerance | `MATCHED` |
| **Medium** | exact amount + approximate entity, OR exact amount + nearby date | `REVIEW_REQUIRED` |
| **Low** | partial/ambiguous metadata | `REVIEW_REQUIRED` |
| none | no candidate | `UNMATCHED` |

Thresholds live on the `CapitalReconciliation` model (`CONFIDENCE`,
`confidenceTier()`, `isAutoMatchable()`), not in the engine, so there is one
source of truth.

### 5.3 The hard rule

**No capital record is ever modified based on a match — not even a HIGH-confidence
one.** The engine only writes `capital_reconciliations` suggestions. A
low-confidence match is `REVIEW_REQUIRED` and can never be auto-applied. Every
suggested match carries a human-readable **explanation** of the signals that
produced it (e.g. `HIGH confidence (0.95): exact amount, exact investor, exact
date`), which is what the dashboard renders.

---

## 6. Reconciliation Actions

> Cited by `capitalReconciliationRoutes.js` / the reconciliation actions issue
> (#766, §6).

A user resolves suggestions through actions, each of which updates status and
writes to the OpenCap audit trail:

- **Confirm Match** — links the QuickBooks transaction to the suggested OpenCap
  capital record.
- **Reject Match** — removes the suggested association; back to
  `UNMATCHED` / `REVIEW_REQUIRED`.
- **Ignore** — marks the transaction as unrelated to capitalization.
- **Find Record / Link** — manual search and link to an existing security /
  investment.
- **Create Capital Record** — for an unmatched transaction, prepopulate a new
  SAFE / convertible note / equity investment / SPV contribution from QuickBooks
  data, but **require explicit user confirmation before creating it — never
  auto-create.**

---

## 7. Data Model

> Cited by `AccountingConnection.js`, `AccountingTransaction.js`,
> `CapitalReconciliation.js` (§7).

Three ZeroDB tables, all **tenant-scoped on `organization_id`** (required,
queryable).

**accounting_connections**
```
id, organization_id, provider, external_company_id (realmId),
access_token_encrypted, refresh_token_encrypted, token_expires_at,
status, last_synced_at, created_at, updated_at
```
- `status`: `active`, `expired`, `revoked`.
- One connection per `(organization_id, provider)`.
- Tokens are encrypted at rest; the row is never returned to a client without
  passing through `sanitize`.

**accounting_transactions**
```
id, organization_id, connection_id, provider, external_transaction_id,
transaction_type, transaction_date, amount, currency, counterparty,
description, account, raw_metadata, created_at, updated_at
```
- `external_transaction_id` **unique per connection** → re-sync dedupe.

**capital_reconciliations**
```
id, organization_id, accounting_transaction_id, capital_record_type,
capital_record_id, confidence_score, status, matched_by, matched_at,
notes, created_at, updated_at
```
- `status`: `MATCHED`, `UNMATCHED`, `REVIEW_REQUIRED`, `RECONCILED`, `IGNORED`.
- `confidence_score` stored numerically.
- `provider` is modelled to support other accounting providers later (Xero).

---

## 8. API Endpoints

> Cited by `quickbooksRoutes.js` (§8), `quickbooksOAuthController.js`,
> `accountingTransactionController.js`, `capitalReconciliationRoutes.js`.

All endpoints require authentication; company is resolved server-side via
`resolveTargetCompanyId` (a body/query `companyId` is never trusted). `admin` is
company-scoped (#1007/#1008).

**QuickBooks integration** — mounted at `/api/v1/integrations/quickbooks`:

| Method | Path | Roles | Description |
|---|---|---|---|
| `GET` | `/connect` | admin, founder | Redirect to Intuit consent |
| `GET` | `/callback` | admin, founder | Exchange code, store connection |
| `GET` | `/status` | read roles | Connection state for Settings |
| `POST` | `/sync` | sync roles (incl. accountant; excl. service_provider) | Pull transactions |
| `GET` | `/transactions` | read roles | List imported transactions |
| `DELETE` | `/` | admin, founder | Disconnect and revoke |

**Capital reconciliation** — mounted at `/api/v1/capital-reconciliation`:

| Method | Path | Description |
|---|---|---|
| `GET` | `/` | List reconciliations |
| `GET` | `/summary` | Summary widget totals |
| `POST` | `/` | Create a reconciliation |
| `POST` | `/:id/confirm` | Confirm match |
| `POST` | `/:id/reject` | Reject match |
| `POST` | `/:id/ignore` | Ignore |
| `POST` | `/:id/link` | Manually link |

Connect/disconnect is narrower than sync: authorising an OAuth grant binds the
company's books to a third-party app and is an ownership decision (admin/founder),
not an operational one. `service_provider` is deliberately excluded from sync so
an outside accountant/law firm cannot trigger a pull of the full general ledger;
`accountant` is included because reconciliation is their job.

---

## 9. Security & Compliance

> Cited by `quickbooksService.js` (§9), `quickbooksOAuthController.js`,
> and the security-review issue (#768).

- **OAuth 2.0 only — no credential storage.** Only OAuth tokens are stored, and
  access/refresh tokens are **encrypted at rest** (`ENCRYPTION_KEY`).
- **CSRF state is load-bearing.** The OAuth `state` is HMAC-signed
  (`QUICKBOOKS_OAUTH_STATE_SECRET`, falling back to `JWT_SECRET`), bound to the
  company and user that began the flow, time-limited, and re-checked against the
  authenticated caller at callback — so a validly-signed state from company A
  cannot complete inside company B, and a captured code cannot be grafted onto a
  victim's tenant.
- **Signed-and-stateless state**, because the deployment runs multiple instances
  behind Railway with no shared session store.
- **Tenant isolation.** Every method takes a `companyId` and resolves its
  connection through a company-scoped lookup; the `realmId` used in request URLs
  always comes from the stored row, never from a caller argument.
- **Read-only by construction.** `_get` is the only function that reaches the
  Accounting API and it is GET-only — there is no write path to QuickBooks, so
  adding one would be a visible change, not an accident (satisfies "no accounting
  write operations without explicit authorization").
- **No token leakage in logs.** Error messages are routed through a redactor
  that strips bearer/refresh tokens, because axios attaches full request config
  to the errors it throws.
- **Webhook signature validation — fail-closed.** `verifyWebhookSignature`
  rejects every webhook when `QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN` is unset
  (deliberately the opposite of the historical Mercury-webhook bug #947/#1062,
  where a missing secret failed open).
- **Audit trail.** Connect, callback, disconnect, sync, and every reconciliation
  action (confirm/reject/ignore/link/create) are recorded via the `auditAction`
  middleware.
- **Boot-time env report (#2251).** `config/validateEnv.js` reports the
  QuickBooks configuration state at startup: a loud warning when partially
  configured, a quiet note when not configured, the `OAUTH_STATE_SECRET →
  JWT_SECRET` fallback, and the resolved Intuit host. See
  `docs/integrations/QUICKBOOKS_SETUP.md`.

---

## 10. MCP Tools

> Cited by the MCP-tools issue (#767, §10).

Reconciliation is exposed through the OpenCap MCP layer so it can be driven by
natural language:

```
quickbooks_connection_status
sync_quickbooks
get_capital_reconciliation_summary
list_unreconciled_transactions
find_capital_match
reconcile_capital_transaction
```

Enables queries such as "Reconcile QuickBooks with my cap table", "Show
financing transactions that haven't been reconciled", "How much capital has
entered QuickBooks that isn't recorded in OpenCap?", and "Find the OpenCap
investment associated with this $250,000 deposit".

Any write-capable tool (anything that creates or modifies a security) **requires
explicit user confirmation before executing** — the same rule as the UI's
"Create Capital Record". No silent agent-driven capitalization changes.

---

## 11. UI States

> Cited by the dashboard issue (#765, §11).

The dashboard must render a designed state for each of: **Not connected,
Connecting, Connected, Syncing, Sync failed, No transactions, Fully reconciled,
Unreconciled transactions, Suggested matches, Manual review** — not just the
happy path. Components stay consistent with the existing OpenCap design system.

---

## 12. Testing

> Cited by the test-suite issue (#769, §12).

Full unit + integration coverage targeting ≥80% per the project standard, across:
OAuth flow (connect, callback, token exchange), token refresh, initial and
incremental sync, duplicate prevention, tenant isolation (cross-org access
denied), the matching algorithm (exact / fuzzy / no match, confidence
thresholds), confirm/reject/ignore/link actions, RBAC enforcement, audit
logging, API error handling, and QuickBooks API failure/retry behaviour.

---

## 13. Configuration

See `docs/integrations/QUICKBOOKS_SETUP.md` for the operator setup guide. The
five required env vars are `QUICKBOOKS_CLIENT_ID`, `QUICKBOOKS_CLIENT_SECRET`,
`QUICKBOOKS_REDIRECT_URI`, `ENCRYPTION_KEY`, and the OAuth-state secret
(`QUICKBOOKS_OAUTH_STATE_SECRET`, falling back to `JWT_SECRET`).
`QUICKBOOKS_ENVIRONMENT` defaults to `sandbox`. All other `QUICKBOOKS_*` vars
have safe defaults.

---

## 14. Rollout Plan

Suggested build order (from epic #759): #761 (data model) → #760 & #762 (OAuth +
service client, parallel) → #763 (sync) → #764 (matching) → #765 & #766
(dashboard + actions, parallel) → #767 (MCP) → #768 & #769 (security review +
test suite) close the epic. Ship against the Intuit **sandbox** first; promote to
the production Intuit host only after Intuit's production-key review (see
AINative-Studio/core#7624).

---

## 15. Future Considerations

Phase 2/3 — the "OpenCap Capital Accounting Layer": full bookkeeping, automated
journal-entry creation, tax prep, payroll reconciliation, automated accounting
corrections, full SPV accounting, carry calculations, LP statements, 409A
automation, and automated financial-diligence packages. Additional providers
(Xero) are modelled for via the `provider` field but not built. Write-back to
QuickBooks remains explicitly out of scope until separately scoped and
authorized.

---

## Appendix A: Intuit QuickBooks Online API Reference

- Accounting API v3 base (sandbox): `https://sandbox-quickbooks.api.intuit.com`
- Accounting API v3 base (production): `https://quickbooks.api.intuit.com`
- Token endpoint: `https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer`
- Authorization endpoint: `https://appcenter.intuit.com/connect/oauth2`
- Revoke endpoint: `https://developer.api.intuit.com/v2/oauth2/tokens/revoke`
- Scope: `com.intuit.quickbooks.accounting`
- Minor version: `70` (default)

## Appendix B: Backlog Issues

Epic #759, sub-issues: #760 OAuth connect flow, #761 data model, #762 service
client, #763 transaction sync, #764 matching engine, #765 dashboard UI, #766
actions API, #767 MCP tools, #768 security review, #769 test suite.
