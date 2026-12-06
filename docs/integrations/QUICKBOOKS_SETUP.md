# QuickBooks Online — Setup Guide

Operator guide for enabling the QuickBooks Online integration (epic #759) on an
OpenCap Stack deployment. The integration lets a company connect its QuickBooks
Online books and reconcile accounting transactions (deposits, payments, journal
entries) against OpenCap capital records (SAFEs, convertible notes, equity
financings, SPV contributions).

The code is complete and read-only by construction — it never writes back to
QuickBooks. What remains per deploy is **configuration**: an Intuit developer
app, its credentials, and a registered redirect URI. This guide covers exactly
that.

> **Full product spec:** [`docs/prd/QUICKBOOKS_INTEGRATION_PRD.md`](../prd/QUICKBOOKS_INTEGRATION_PRD.md)

---

## 1. Create an Intuit developer app

1. Sign in at the Intuit Developer portal: <https://developer.intuit.com>.
2. **Create an app** → choose the **QuickBooks Online and Payments** platform.
3. Grant the app the **Accounting** scope (`com.intuit.quickbooks.accounting`).
   This is the only scope the integration requests, and it is what authorises
   the ledger reads the sync depends on.
4. Each Intuit app carries **two credential sets**: one for the **Development**
   (sandbox) keys and one for the **Production** keys. They are different client
   ids/secrets and point at different Intuit hosts — see
   [§4 Sandbox vs production](#4-sandbox-vs-production). Start with sandbox.
5. From **Keys & OAuth**, copy the **Client ID** and **Client Secret** for the
   environment you are configuring.

---

## 2. Register the redirect URI

Intuit only redirects back to a redirect URI that is **registered on the app
verbatim** — an exact string match, scheme and path included. Add it under the
app's **Keys & OAuth → Redirect URIs**.

The integration's routes are mounted at `/api/v1/integrations/quickbooks`, and
the OAuth callback is the `/callback` endpoint on that router. So the redirect
URI to register is your deployment's public origin plus that path:

```
https://<your-host>/api/v1/integrations/quickbooks/callback
```

For the production deployment (`opencapstack.com`):

```
https://opencapstack.com/api/v1/integrations/quickbooks/callback
```

The **exact same value** must be set as the `QUICKBOOKS_REDIRECT_URI` env var
(see §3). The backend sends `redirect_uri` on both the consent redirect **and**
the token exchange (deliberately, so the binding is ours and not a courtesy of
the provider), so a mismatch between the registered URI and the env var fails
the connect flow outright.

---

## 3. Environment variables

### Required (the five that gate the integration)

Set these on the deployment (Railway service variables for the live service —
not committed to `.env`). If **some but not all** are set, the boot log emits a
loud `WARNING` that the integration is only partially configured, because that
is the state that looks healthy at boot and fails only when a user clicks
"Connect QuickBooks". If **none** are set, boot logs a quiet "not configured"
note — the integration is optional.

| Variable | Purpose | Failure mode when absent |
|---|---|---|
| `QUICKBOOKS_CLIENT_ID` | Intuit app client id | `isConfigured()` is false; `/connect` returns 503 |
| `QUICKBOOKS_CLIENT_SECRET` | Intuit app client secret | same |
| `QUICKBOOKS_REDIRECT_URI` | Must equal the URI registered in §2 | `/connect` throws before redirecting |
| `ENCRYPTION_KEY` | Encrypts access/refresh tokens at rest (64 hex chars) | token encryption throws on the callback write |
| `QUICKBOOKS_OAUTH_STATE_SECRET` | Signs the OAuth CSRF `state` | **falls back to `JWT_SECRET`** — see note below |

**`QUICKBOOKS_OAUTH_STATE_SECRET` fallback.** This one does not fail when unset:
the OAuth-state signer resolves `QUICKBOOKS_OAUTH_STATE_SECRET || JWT_SECRET`, so
with it unset the CSRF state is signed with the session-signing secret. That is
a deliberate, supported fallback. It is reported at boot (an `INFO` line) so the
reuse is visible rather than silent; set a dedicated secret to sign state
independently of sessions.

`ENCRYPTION_KEY` must be exactly 64 hex characters (32 bytes). Generate one with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Optional but notable

| Variable | Default | Notes |
|---|---|---|
| `QUICKBOOKS_ENVIRONMENT` | `sandbox` | `production` switches the Intuit API host. **A prod deploy that forgets this reads the sandbox host and finds no real data.** The resolved host is printed at boot. |
| `QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN` | _(unset)_ | The Intuit webhook verifier token. Already **fail-closed**: `verifyWebhookSignature` rejects every webhook when it is unset. Only needed if you use QuickBooks webhooks for near-real-time sync. |

### Optional with safe defaults (no action needed)

These all have safe defaults in the code and need setting only to override the
Intuit endpoints or tune behaviour:

`QUICKBOOKS_API_BASE_URL` (overrides the environment-derived host),
`QUICKBOOKS_TOKEN_URL`, `QUICKBOOKS_AUTH_URL`, `QUICKBOOKS_REVOKE_URL`,
`QUICKBOOKS_SCOPE` (default `com.intuit.quickbooks.accounting`),
`QUICKBOOKS_MINOR_VERSION` (default `70`),
`QUICKBOOKS_TIMEOUT_MS` (default `30000`),
`QUICKBOOKS_OAUTH_STATE_TTL_MS` (default 10 minutes),
`QUICKBOOKS_SYNC_LOOKBACK_MONTHS`, `QUICKBOOKS_SYNC_OVERLAP_MINUTES`.

### Example (sandbox)

```bash
QUICKBOOKS_CLIENT_ID=ABxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
QUICKBOOKS_CLIENT_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
QUICKBOOKS_REDIRECT_URI=https://opencapstack.com/api/v1/integrations/quickbooks/callback
QUICKBOOKS_ENVIRONMENT=sandbox
ENCRYPTION_KEY=<64 hex chars>
QUICKBOOKS_OAUTH_STATE_SECRET=<dedicated secret; optional, falls back to JWT_SECRET>
# QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN=<only if using webhooks>
```

---

## 4. Sandbox vs production

Intuit hosts sandbox and production on **different domains**, and the app has a
separate credential set for each. The backend resolves the API host as:

1. `QUICKBOOKS_API_BASE_URL` if set (explicit override), otherwise
2. the `QUICKBOOKS_ENVIRONMENT` switch:

| `QUICKBOOKS_ENVIRONMENT` | Resolved API host |
|---|---|
| unset / anything but `production` | `https://sandbox-quickbooks.api.intuit.com` (default) |
| `production` | `https://quickbooks.api.intuit.com` |

The default is **sandbox** on purpose: a misconfigured deployment should read
nobody's real books. The resolved host is printed in the boot log (an `INFO`
line from `config/validateEnv.js`), so you can confirm which one a deploy is
actually using.

**To go to production:**

1. In the Intuit app, obtain the **Production** keys (a separate client
   id/secret from sandbox) and complete Intuit's production-key review.
2. Register the production redirect URI on the app (§2).
3. Set `QUICKBOOKS_ENVIRONMENT=production` **and** swap in the production
   `QUICKBOOKS_CLIENT_ID` / `QUICKBOOKS_CLIENT_SECRET`.
4. Redeploy and confirm the boot log reports
   `QuickBooks Intuit host in use: https://quickbooks.api.intuit.com [production]`.

> Setting `QUICKBOOKS_ENVIRONMENT=production` while leaving the sandbox client
> id/secret in place will not work — sandbox credentials are rejected by the
> production host. The two must be switched together.

---

## 5. Verifying a connection

1. Confirm the boot log shows no "partially configured" warning and prints the
   expected Intuit host.
2. In the app, go to **Settings → Integrations** and click **Connect
   QuickBooks**. Only `admin` / `founder` roles can connect or disconnect.
3. Complete the Intuit consent screen. On success the status endpoint
   (`GET /api/v1/integrations/quickbooks/status`) reports the connected company
   name and `connected: true`.
4. Trigger a sync (`POST /api/v1/integrations/quickbooks/sync`) and check that
   transactions import.

---

## 6. Troubleshooting

| Symptom | Likely cause |
|---|---|
| `/connect` returns 503 "not configured on this server" | `QUICKBOOKS_CLIENT_ID` / `QUICKBOOKS_CLIENT_SECRET` not set |
| Consent screen errors on redirect URI mismatch | `QUICKBOOKS_REDIRECT_URI` does not exactly match the URI registered on the Intuit app (§2) |
| Connect succeeds but syncs find no data in production | `QUICKBOOKS_ENVIRONMENT` left at the sandbox default — check the boot host line |
| Callback returns 400 "Invalid or expired OAuth state" | state expired (default 10 min), or the signing secret changed between `/connect` and `/callback` |
| Webhooks all rejected | `QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN` unset (fail-closed by design) |
