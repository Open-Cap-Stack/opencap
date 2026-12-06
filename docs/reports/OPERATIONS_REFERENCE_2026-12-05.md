# OpenCap Stack — Operations & Environment Reference

**Last updated:** 2026-12-05

This document captures the production configuration and operational setup steps
that are not obvious from the code alone. It is aimed at operators and
contributors who need to run, deploy, or debug OpenCap Stack. For local
development setup, see the root [README](../../README.md); this doc focuses on
production-grade configuration and integrations.

---

## Production environment variables

The production API deploys to the Railway service **`opencapstack.com`** (not
the project-level default). Core variables beyond the ZeroDB credentials:

| Variable | Purpose | Notes |
|----------|---------|-------|
| `JWT_SECRET` | Login token signing | Required. |
| `JWT_RESET_SECRET` | Password-reset token signing | **Must be distinct from `JWT_SECRET`** so a reset token can never authenticate as a login token. |
| `JWT_VERIFICATION_SECRET` | Email-verification token signing | Distinct value. |
| `AINATIVE_OAUTH_REQUIRE_STATE` | Enforce CSRF `state` on OAuth | Set `true` **only after** the frontend sends `state` on its OAuth start call. |
| `MERCURY_API_KEY` | Mercury banking API auth | A read token suffices for reads; a **write-enabled** token is required to create webhooks. |
| `MERCURY_WEBHOOK_SECRET` | Verify Mercury webhook signatures | Obtained once from the Mercury webhook-create response (see below). |
| `RESEND_API_KEY` / `EMAIL_PASS` | Transactional email via Resend | The `opencapstack.com` domain is verified in Resend; delivery confirmed. |

Generate each signing secret with a strong random value (`openssl rand -hex 32`)
and never reuse one across variables.

### Verifying a variable is set on the deployed service

```bash
railway variables --service "opencapstack.com" --kv | grep VARIABLE_NAME
```

Setting a variable auto-triggers a redeploy; confirm the new SHA is live with:

```bash
curl -s https://api.opencapstack.com/health | jq -r .commit
```

---

## Mercury banking webhook setup

Mercury webhooks are **created via Mercury's API, not the dashboard**. The
OpenCap endpoint is `POST /api/v1/webhooks/mercury`.

1. **Confirm the endpoint is reachable.** Unsigned POST returns `200` while
   `MERCURY_WEBHOOK_SECRET` is unset (so Mercury's verification probe passes):

   ```bash
   curl -s -o /dev/null -w "%{http_code}" \
     -X POST https://api.opencapstack.com/api/v1/webhooks/mercury \
     -H 'Content-Type: application/json' -d '{}'
   # → 200
   ```

2. **Create the webhook** with a **write-enabled** Mercury token (a read-only
   token returns `403 readWriteTokenRequired`):

   ```bash
   curl -X POST https://api.mercury.com/api/v1/webhooks \
     -H "Authorization: Bearer $WRITE_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"url":"https://api.opencapstack.com/api/v1/webhooks/mercury"}'
   ```

   The response includes a `secret` **once** — save it immediately.

3. **Store it** as `MERCURY_WEBHOOK_SECRET` on the `opencapstack.com` service.

4. **Verify signature enforcement is live.** Once the secret is set, an unsigned
   POST should return `401`, and a correctly-signed one should return `200`.
   Mercury signs `${timestamp}.${rawBody}` with HMAC-SHA256 (hex), delivered in
   the `Mercury-Signature: t=<unix>,v1=<hex>` header, within a 300-second window.

**Implementation detail that caused a prod outage:** the webhook route uses
`express.raw()` to capture `req.rawBody` for signature verification. A globally
mounted `express.json()` in another router (mounted at `/`) can drain the body
stream first, leaving `req.rawBody` unset and 401-ing every delivery. Keep any
app-wide JSON parser **scoped** to its own paths so it does not consume the
webhook's raw body (see the ACP router's scoped parser for the pattern).

---

## MCP server (`@opencapstack/mcp-server`)

The MCP server lets any MCP client (Claude, Cursor, etc.) manage a cap table.
It is published to npm from `packages/opencap-mcp`.

- The **published `dist/` is the shipped product** — `src/` is only compiled by
  `tsc` and read by tests. The package commits a built `dist/`.
- Irreversible tools (e.g. `mercury_send_payment`) carry explicit confirmation
  gates. These live in `dist/confirm.js` + per-tool `confirm:` parameters.
- **Publishing gotcha:** a version bump that is published but whose gates aren't
  in the tarball is undetectable if the version number didn't change. The
  release flow therefore bumps the version (gates are a behavior change → minor
  bump) and verifies the published tarball from the registry carries
  `dist/confirm.js`:

  ```bash
  cd packages/opencap-mcp
  npm run build                                   # verify dist has the gates
  npm version minor                               # behavior change → minor
  npm publish --access public
  npm pack @opencapstack/mcp-server@<version>     # verify the REGISTRY tarball
  ```

  The `npm run verify:mcp` chain includes `check:mcp-published` which asserts
  the published artifact matches the committed `dist`.

---

## Blog / content (shared Strapi instance)

The OpenCap and AINative blogs **share one Strapi instance**. The OpenCap blog
(`opencapstack.com/blog`) filters every fetch by `category.slug = "opencap-stack"`
in `lib/strapiService.js` so AINative content is never mixed in. **Any new
OpenCap post must be created with the "OpenCap Stack" category** or it will not
appear on the blog. Verify the filter is clean:

```bash
BASE=https://ainative-community-production.up.railway.app
curl -s "$BASE/api/blog-posts?filters[category][slug][\$eq]=opencap-stack&pagination[pageSize]=1" \
  | jq '.meta.pagination.total'
```

---

## Deploy verification checklist

After any merge to `main`:

1. `curl -s https://api.opencapstack.com/health | jq -r .commit` reaches your SHA (or a descendant).
2. For an endpoint change, exercise it live (an ancestor-of-live SHA is valid proof the fix is deployed).
3. Railway deployment status `REMOVED` means *superseded*, not failed.
