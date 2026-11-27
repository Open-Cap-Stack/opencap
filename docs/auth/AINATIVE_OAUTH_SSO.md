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
```

## Authentication Flow

```
User clicks "Sign in with AINative"
        │
        ▼
Frontend generates PKCE verifier + challenge, stores in sessionStorage
        │
        ▼
Redirect to: api.ainative.studio/oauth/authorize
  ?client_id=...&redirect_uri=...&response_type=code
  &scope=user:profile&state=...&code_challenge=...&code_challenge_method=S256
        │
        ▼
User logs in on AINative login page
        │
        ▼
AINative redirects to: opencapstack.com/api/auth/callback/ainative?code=...&state=...
        │
        ▼
Next.js API route redirects to: /auth/ainative/callback?code=...&state=...
        │
        ▼
Callback page sends { code, code_verifier, redirect_uri } to OCS backend
  POST /api/v1/auth/exchange-token
        │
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
Issue OCS JWT + refresh token
        │
        ▼
Frontend stores tokens, redirects:
  - Existing user (has companyId) → /dashboard
  - New user (no companyId) → /company-setup
```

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
| `GET /auth/oauth/ainative/start` → `/callback/ainative` | **Yes.** The server mints an HMAC-SHA256-signed, 10-minute state and the callback verifies it. |
| `/callback/ainative` with a legacy unsigned state | **No**, while `AINATIVE_OAUTH_REQUIRE_STATE` is unset. Accepted for compatibility, logged loudly. |
| `POST /auth/exchange-token` with no `state` | **No**, same flag, same reason. |

**`AINATIVE_OAUTH_REQUIRE_STATE=true` is what closes it.** Until it is set, only
the server-initiated path is protected. The flag exists because there was no
server-side initiation endpoint when #1751 was filed — the frontend chose
`state` itself, so requiring a signature in one step would have rejected every
genuine login. Flip it once clients use `/oauth/ainative/start`.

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
- `controllers/authController.js` — `exchangeAINativeToken()`
- `middleware/authMiddleware.js` — `provisionAINativeUser()`
- `routes/v1/authRoutes.js` — `POST /exchange-token`

## Related Issues
- #665 — AINative OAuth 2.0 SSO integration
