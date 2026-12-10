# @opencapstack/mcp-server

An MCP (Model Context Protocol) server for OpenCap Stack. Connect your cap table to Claude Desktop, Claude Code, Cursor, and any MCP-compatible client to manage stakeholders, share classes, SAFEs, dilution models, waterfall analyses, and financial reports — all through natural language.

---

## Quick start

```bash
npx @opencapstack/mcp-server
```

The server reads your API key from the `OPENCAP_API_KEY` environment variable and starts on stdio by default.

---

## Configuration

### Claude Desktop

Add the following to your Claude Desktop config file:

- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "opencap": {
      "command": "npx",
      "args": ["@opencapstack/mcp-server"],
      "env": {
        "OPENCAP_API_KEY": "your-jwt-token-here",
        "OPENCAP_BASE_URL": "https://api.opencapstack.com"
      }
    }
  }
}
```

Restart Claude Desktop after saving.

### Claude Code

Add to your Claude Code MCP settings (`.claude/settings.json` or via `claude mcp add`):

```json
{
  "mcpServers": {
    "opencap": {
      "command": "npx",
      "args": ["@opencapstack/mcp-server"],
      "env": {
        "OPENCAP_API_KEY": "your-jwt-token-here"
      }
    }
  }
}
```

Or from the command line:

```bash
claude mcp add opencap npx @opencapstack/mcp-server
```

---

## Environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `OPENCAP_API_KEY` | Yes | — | Your OpenCap JWT token. Get one at `https://api.opencapstack.com/api/v1/auth/login` |
| `OPENCAP_BASE_URL` | No | `https://api.opencapstack.com` | Base URL for the OpenCap API. **Must NOT include `/api/v1`** (the tools add this automatically). Correct: `https://api.opencapstack.com`. Wrong: `https://api.opencapstack.com/api/v1`. If the suffix is present it will be stripped automatically with a warning. |
| `TRANSPORT` | No | `stdio` | Transport mode: `stdio` or `sse` |
| `PORT` | No | `3001` | Port for the SSE HTTP server (only used when `TRANSPORT=sse`) |

---

## Available tools

| Tool | Description |
|------|-------------|
| `list_stakeholders` | List all stakeholders in the cap table |
| `get_stakeholder` | Get details for a stakeholder by ID |
| `create_stakeholder` | Add a new stakeholder |
| `update_stakeholder` | Update an existing stakeholder |
| `list_share_classes` | List all share classes |
| `get_share_class` | Get details for a share class by ID |
| `create_share_class` | Create a new share class |
| `list_equity_plans` | List all equity plans |
| `get_equity_plan` | Get details for an equity plan |
| `create_equity_plan` | Create a new equity incentive plan |
| `list_equity_grants` | List equity grants (filter by employee, status, or grant type) |
| `get_equity_grant` | Get details for an equity grant by ID |
| `create_equity_grant` | Issue a new equity grant (ISO, NSO, RSA, RSU, SAR, or phantom); requires `confirm: true` |
| `update_equity_grant` | Update an existing equity grant |
| `get_vesting_schedule` | Get the computed vesting schedule/status for a grant |
| `list_safes` | List all SAFE instruments |
| `get_safe` | Get details for a SAFE by ID |
| `create_safe` | Record a new SAFE |
| `update_safe` | Update a SAFE (e.g. record conversion) |
| `list_documents` | List cap table documents |
| `get_document` | Get a document by ID |
| `search_documents` | Search documents by keyword |
| `get_latest_valuation` | Get the most recent 409A valuation |
| `get_valuation_history` | Get the valuation history timeline |
| `create_valuation_request` | Record a new valuation |
| `calculate_dilution` | Model dilution from a new issuance |
| `get_fully_diluted_shares` | Get fully diluted share count |
| `run_waterfall_analysis` | Model exit proceeds distribution |
| `list_financial_reports` | List financial reports |
| `get_financial_report` | Get a financial report by ID |
| `create_financial_report` | Generate a new financial report |

### Employee-equity lifecycle

| Tool | Description |
| --- | --- |
| `get_import_template` | Get the CSV header template for bulk stakeholder import |
| `import_stakeholders` | Bulk-import a team of stakeholders from CSV (async: returns a `jobId`); requires `confirm: true` |
| `get_import_status` | Get the status/result of an async import job by `jobId` |
| `list_invites` | List employee/stakeholder invitations (email, role, status) |
| `invite_employee` | Invite an employee/stakeholder by email; sends an email, requires `confirm: true` |
| `get_my_equity` | Employee self-service: the caller's own equity grants (not the whole cap table) |
| `get_my_documents` | Employee self-service: the caller's own documents |
| `list_grant_templates` | List built-in equity-grant templates (type + default vesting) |
| `create_grant_from_template` | Issue a grant from a named template; requires `confirm: true` |
| `exercise_grant` | Exercise all/part of an option grant; requires `confirm: true` |
| `get_exercise_request` | Get an option-exercise request by ID |
| `list_exercise_requests` | List a company's option-exercise requests |
| `get_employee_grants` | Get all grants for a specific employee (admin/founder view) |
| `get_employee_grant_summary` | Get an employee's granted/vested/exercised/outstanding summary |

### Digital signatures

| Tool | Description |
| --- | --- |
| `list_signature_requests` | List digital-signature requests (document, signer, status) |
| `request_signature` | Create a signature request for a document (e.g. a grant letter); requires `confirm: true` |
| `send_signature_request` | Email a created signature request to its signer; requires `confirm: true` |
| `get_signature_status` | Get a signature request's status (sent/viewed/signed/declined/expired) |
| `get_signature_audit_trail` | Get the full event audit trail for a signature request |

> The table above documents the most commonly used tools. The server exposes
> additional tools (board management, KYC, Mercury banking, portfolio views,
> QuickBooks reconciliation, document/data-room operations). Run the `whoami`
> and `list_workflows` tools, or inspect the MCP `tools/list` response, for the
> full set.

---

## Self-hosted usage

If you run your own OpenCap Stack instance, set `OPENCAP_BASE_URL` to your instance's root URL (without the `/api/v1` path -- the MCP tools add this automatically):

```json
{
  "env": {
    "OPENCAP_API_KEY": "your-jwt-token",
    "OPENCAP_BASE_URL": "https://opencap.yourcompany.internal"
  }
}
```

> **Common mistake:** Do not set `OPENCAP_BASE_URL` to `https://opencap.yourcompany.internal/api/v1`. The `/api/v1` prefix is appended by each tool automatically. If you include it, all requests will use a doubled path like `/api/v1/api/v1/...`. The server will strip a trailing `/api/v1` and log a warning, but it is best to set the correct value upfront.

### SSE transport (web clients)

Start the server in SSE mode for HTTP-based MCP clients:

```bash
TRANSPORT=sse PORT=3001 OPENCAP_API_KEY=your-token npx @opencapstack/mcp-server
```

The server will expose:
- `GET /sse` — SSE connection endpoint
- `POST /messages?sessionId=<id>` — message endpoint

---

## Security

**Never hardcode your API key.** Always pass it through environment variables.

- Do not commit `.env` files containing `OPENCAP_API_KEY` to source control.
- Rotate your API key regularly at `https://app.opencapstack.com/settings`.
- When using the SSE transport, run the server behind a reverse proxy with TLS and access controls.
- API keys are scoped to your account — treat them like passwords.

---

## Development

```bash
git clone https://github.com/Open-Cap-Stack/opencapstack
cd packages/opencap-mcp
npm install
npm run build   # compile TypeScript
npm run dev     # run with tsx (no compile step)
npm test        # run Jest tests
```

---

## License

MIT
