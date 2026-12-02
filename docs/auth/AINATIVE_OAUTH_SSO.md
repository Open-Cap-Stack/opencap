# AINative OAuth 2.0 SSO — Sign in with AINative

## Overview

OpenCap Stack supports "Sign in with AINative" via OAuth 2.0 Authorization Code flow with PKCE. Users with AINative accounts can authenticate into OCS without creating a separate account.

## OAuth Configuration

| Parameter | Value |
|-----------|-------|
| Client ID | `f064e124-9a9e-4ccd-92dc-f7c3b62c9190` |
| Authorize URL | `https://api.ainative.studio/oauth/authorize` |
| Token URL | `https://api.ainative.studio/v1/oauth/token` |
| UserInfo URL | `https://api.ainative.studio/oauth/userinfo` |
| Redirect URI | `https://opencapstack.com/api/auth/callback/ainative` |
| Scope | `user:profile` |
| PKCE | S256 (required) |
| Discovery | `https://api.ainative.studio/.well-known/openid-configuration` |

## Environment Variables

Set in Railway (backend service):

```bash
AINATIVE_OAUTH_CLIENT_ID=f064e124-9a9e-4ccd-92dc-f7c3b62c9190
AINATIVE_OAUTH_CLIENT_SECRET=<secret — stored in Railway env vars>

# Issue #1751 / #1780 — OAuth state CSRF binding.
#
# AINATIVE_OAUTH_REQUIRE_STATE  (optional, default off — and currently UNSET in
#   production). When `true`, an absent or unsigned `state` is REFUSED on both
#   /callback/ainative and /exchange-token. Until it is set, those two paths
#   accept a legacy unsigned state and the CSRF hole #1751 describes is OPEN.
#   See the CSRF section below and the table of which paths are bound.
#
#   DO NOT SET THIS FIRST. Clients must be using
#   GET /api/v1/auth/oauth/ainative/start before you enable it — the legacy
#   frontend path sends no state, so enabling it ahead of that rejects every
#   genuine login. #1780 records the required ordering. A startup warning
#   announces the gap on every boot while the flag is off.
#
#   Only the literal string `true` (any case) counts. `1`, `yes` and `on` read
#   as OFF — see utils/oauthState.js `isStateEnforced`.
AINATIVE_OAUTH_REQUIRE_STATE=false

# AINATIVE_OAUTH_STATE_SECRET  (optional). HMAC key for signing the state.
#   Falls back to JWT_SECRET when unset, and THROWS if neither is set rather
#   than signing with an empty key — an empty-keyed HMAC still produces a
#   stable signature, so every state would verify and the control would look
#   like it was working. A dedicated key is preferable eventually (the concern
#   #1249 raises about sharing the login signing key), but it is an improvement
#   and not a prerequisite; rotating it invalidates in-flight states for 10min.
```

## Authentication Flow

### Current flow — server-initiated (CSRF-bound)

This is the flow to implement. The SERVER mints the PKCE verifier and the signed
`state`; neither is chosen by the browser. Added by #1751 — see the CSRF section
for why a client-chosen state and a client-chosen verifier protected nobody.

```
User clicks "Sign in with AINative"
        │
        ▼
Frontend calls the OCS backend (credentialed XHR), which begins the flow:
  GET /api/v1/auth/oauth/ainative/start   ->  200 { authorizeUrl }
        │
        │   server-side: generates an S256 PKCE verifier (never leaves the
        │   server), and an HMAC-SHA256-signed, 10-minute `state` carrying
        │   that verifier inside the signature. #2157: also sets the
        │   `ocs_ainative_oauth` cookie (HttpOnly, SameSite=Lax, Secure in
        │   production, Path=/api/v1/auth, 10 min) holding a random nonce whose
        │   SHA-256 is the state's `bind` claim
        ▼
Browser navigates to: api.ainative.studio/v1/oauth/authorize
  ?client_id=...&redirect_uri=<from API_HOST, never the Host header>
  &response_type=code&state=<signed>&code_challenge=...&code_challenge_method=S256
        │
        ▼
User logs in on AINative login page
        │
        ▼
AINative redirects the browser back to the OCS backend:
  GET /api/v1/auth/callback/ainative?code=...&state=<signed>
        │
        │   server-side: VERIFIES the state signature and TTL, and that the
        │   binding cookie matches the state's `bind` claim (#2157). It does
        │   NOT mint a session here: it redirects to
        │   <FRONTEND_URL>/auth/ainative/callback?code=...&state=...
        ▼
Frontend checks `state` equals the one this tab stored at start, then
  POST /api/v1/auth/exchange-token { code, state }   (withCredentials)
        │
        │   server-side: verifies signature, TTL and the binding cookie again,
        │   consumes the cookie, takes the PKCE verifier from the signed payload
        ▼
Backend exchanges code for access_token (server-side, with client_secret)
  POST api.ainative.studio/v1/oauth/token
        │
        ▼
Backend resolves user profile:
  1. Try GET /oauth/userinfo
  2. Fallback: GET /api/v1/auth/me
  3. Fallback: decode JWT payload (sub = email)
        │
        ▼
Match or provision OCS user by email
        │
        ▼
Issue OCS JWT + refresh token in the exchange-token RESPONSE BODY
(never in a URL — #2157)
        │
        ▼
Frontend stores tokens, redirects:
  - Existing user (has companyId) → /dashboard
  - New user (no companyId) → /company-setup
```

### Legacy flow — frontend-initiated (NOT CSRF-bound)

Documented because it is still accepted and is what the live frontend does
today. **Do not build against it.** It is the flow #1751 reproduced the attack
on, and it remains open while `AINATIVE_OAUTH_REQUIRE_STATE` is unset:

```
Frontend generates the PKCE verifier + challenge, stores it in sessionStorage,
builds the authorize URL itself and CHOOSES `state`
        │
        ▼
… AINative … → GET /api/v1/auth/callback/ainative?code=…&state=…
   or the callback page posts to POST /api/v1/auth/exchange-token
        │
        ▼
state is UNSIGNED, so the server cannot verify it — accepted for compatibility
and logged loudly, until the flag is enabled
```

Two reasons it cannot be protected as-is, both of which the server-initiated
flow above fixes:

1. A server cannot verify a signature on a state it never minted. This is why
   enabling `AINATIVE_OAUTH_REQUIRE_STATE` before clients move would reject
   every genuine login rather than only attacks.
2. The PKCE verifier travels through the browser inside `state`, where a third
   party can choose it — so PKCE binds the code to the *attacker's* client in
   the attack scenario rather than to the victim's.

Migration: point the "Sign in with AINative" control at
`GET /api/v1/auth/oauth/ainative/start` and delete the client-side PKCE and
`state` generation. Nothing else changes — the callback and token handling are
the same. Then set the flag (#1780).

## User Provisioning

### Existing user (email match)
- Returns existing OCS account with all roles/permissions intact
- Updates `lastLogin` timestamp

### New user (no email match)
- Auto-provisioned with:
  - Role: `employee`
  - Status: `active`
  - Auth provider: `ainative`
  - Random password (SSO users don't use password auth)
  - No companyId (null)
- Redirected to `/company-setup` to either:
  1. Create a new company (user becomes founder/admin)
  2. Join an existing company via invite code

## Security

- **client_secret** never touches the browser — token exchange is server-side only
- **redirect_uri** comes from `API_HOST` server configuration, never from the
  request's `Host` header (issue #1751; #1306 is the same fix for QuickBooks)
- Auto-provisioned users get a random 32-byte password (unusable for direct login)
- Rate-limited: `/exchange-token`, `/ainative-login`, `/oauth/ainative/start`
  and `/callback/ainative` all use the `/auth/login` limits

### CSRF protection — read this before relying on it

**This section previously read "state parameter prevents CSRF attacks". That
was false**, and issue #1751 reproduced the consequence: an attacker-chosen
`state` was accepted and acted on, and `GET /auth/callback/ainative` minted a
real 24h access token plus a 7d refresh token for the **attacker's** identity
into the victim's browser. A reviewer checking this flow for CSRF protection
found a written claim that it existed. #1702's lesson applies — a document that
misdescribes a control is worse than one that is silent, because it stops the
next person looking.

Accurate current state:

| path | CSRF-bound? |
|---|---|
| `GET /api/v1/auth/oauth/ainative/start` → `/callback/ainative` → `/exchange-token` | **Only with `AINATIVE_OAUTH_REQUIRE_STATE=true`.** A valid signature alone is NOT enough: `/start` is unauthenticated, so an attacker can mint their own valid state and plant it, with their own code, in a victim's browser (#2157). The state is therefore also bound to the initiating browser by the `ocs_ainative_oauth` cookie, and both the callback and exchange-token compare them. With the flag unset, a missing or mismatched binding is logged and accepted. |
| `/callback/ainative` with a legacy unsigned state | **No**, while `AINATIVE_OAUTH_REQUIRE_STATE` is unset. Accepted for compatibility, logged loudly. |
| `POST /auth/exchange-token` with no `state` | **No**, same flag, same reason. |

**`AINATIVE_OAUTH_REQUIRE_STATE=true` is what closes it.** Until it is set, no
path is protected against a determined attacker, because the unsigned and
unbound branches are still accepted. The flag exists because there was no
server-side initiation endpoint when #1751 was filed — the frontend chose
`state` itself, so requiring a signature in one step would have rejected every
genuine login. Flip it once clients use `GET /api/v1/auth/oauth/ainative/start` (#1780).

**PKCE is not a substitute, and was not one here.** PKCE binds an authorization
code to the client that began the flow — in this attack the attacker *is* that
client and supplies both the challenge and the verifier. The verifier also used
to travel inside `state` through the victim's browser, where a third party could
choose it; it is now generated server-side and carried inside the signed state.

## Files

### Frontend (opencap-frontend)
- `lib/authService.js` — `initiateAINativeLogin()`, `handleAINativeCallback()`
- `app/api/auth/callback/ainative/route.js` — redirect handler
- `app/auth/[provider]/callback/page.jsx` — code exchange + redirect logic

### Backend (opencapstack)
- `controllers/authController.js`
  - `ainativeOAuthStart()` — mints the server-side PKCE verifier and the signed
    state; the entry point of the CSRF-bound flow (#1751)
  - `ainativeOAuthCallback()` — verifies the state and its browser binding,
    then hands `code`+`state` back to the frontend (signed path, #2157), or,
    for a legacy unsigned state with the flag off, exchanges the code and
    redirects with the tokens in the URL (legacy only)
  - `exchangeAINativeToken()` — the JSON variant of the same exchange; honours a
    signed state when supplied
- `utils/oauthState.js` — `createState` / `verifyState` (HMAC-SHA256,
  `timingSafeEqual`, 10-minute TTL, throws when no signing secret is set) and
  `isStateEnforced()`, the single predicate both gates and the startup warning
  read so they cannot disagree (#1780)
- `config/validateEnv.js` — the boot warning emitted while
  `AINATIVE_OAUTH_REQUIRE_STATE` is off (#1780)
- `middleware/authMiddleware.js` — `provisionAINativeUser()`
- `routes/v1/authRoutes.js`
  - `GET  /oauth/ainative/start`  → `/api/v1/auth/oauth/ainative/start`
  - `GET  /callback/ainative`     → `/api/v1/auth/callback/ainative`
  - `POST /exchange-token`        → `/api/v1/auth/exchange-token`

## Related Issues
- #665 — AINative OAuth 2.0 SSO integration
