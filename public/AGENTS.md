# OpenCap Stack — agent guide

Cap table management for startups, exposed as a machine-readable API.
Stakeholders, share classes, equity grants, SAFEs, 409A valuations, vesting,
dilution, waterfall analysis, tax and reporting. Aligned with the Open Cap
Table Alliance (OCTA) schema.

- API host: `https://api.opencapstack.com`
- OpenAPI: `https://api.opencapstack.com/openapi.json`
- Short context: `https://api.opencapstack.com/llms.txt`
- Full reference: `https://api.opencapstack.com/llms-full.txt`

## Fastest path: the MCP server

```bash
npm install -g @opencapstack/mcp-server
```

Transport `streamable-http` against `https://opencapstack.com/api/v1/mcp`,
authenticated with `Authorization: Bearer <api key>`. Generate a key at
`https://opencapstack.com/settings` → API Keys.

Discovery document: `https://api.opencapstack.com/.well-known/mcp-servers.json`

Orient before writing: call `whoami`, then `cap_table_summary`. The first tells
you which company and role you hold; the second tells you the shape of the data
before you change any of it.

## REST access

```
Base:  https://api.opencapstack.com/api/v1
Auth:  Authorization: Bearer <JWT or API key>
Spec:  https://api.opencapstack.com/openapi.json
```

## Self-onboarding

```
GET  /api/v1/agents/capabilities     public — the scopes that can be granted
POST /api/v1/agents/onboard          authenticated; admin or super_admin
POST /api/v1/agents/self-provision   capability-capped
```

`GET /api/v1/agents/capabilities` needs no credential and is the right first
request: it tells you the scope vocabulary before you ask for any of it.

## The rules that will bite you

**One company per token.** Every record belongs to exactly one company and a
token is scoped to one company. Do not infer or supply a company id you were
not given: for a non-platform role, server-side scoping ignores it rather than
refusing, so a request naming another company is silently scoped back to yours
instead of failing. `admin` is company-scoped; only `super_admin` crosses.

**Numbers may arrive as strings.** Share counts and monetary amounts can be
JSON strings. Coerce before arithmetic — `"1000000" + "4000000"` is
`"010000004000000"`, not `5000000`, and `"500000" > "2000000"` is `true`.
This is a storage-layer property, not an endpoint quirk.

**A 404 is ambiguous on purpose.** On a by-id read it means "absent" or
"belongs to another company", indistinguishably, so ids cannot be enumerated
across tenants. Do not treat it as proof a record does not exist.

**Ids are opaque.** Read them from a list response; never construct one.

**Write operations that move money or change capitalization require explicit
confirmation.** MCP tools for those are gated behind a confirm flag. Ask the
human first; that gate exists because the operation is irreversible, not as
ceremony.

## Questions this API answers well

- Dilution impact of a SAFE or priced round, including the option pool.
- Fully diluted share count, by class.
- Exit proceeds per stakeholder at a given valuation (waterfall).
- Vesting status and upcoming vest dates for any grant.
- 83(b) election deadlines.
- Current 409A fair market value and its expiry.
- Remaining unallocated option pool.

## Honest limits

- No cross-company reporting for a company-scoped token.
- Reconciliation never creates a capital record as a side effect; linking an
  accounting transaction to a SAFE or note does not mint one.
- Automated matching will not modify a capitalization record on a
  low-confidence match.

## Contact

- Support: support@opencapstack.com
- Security: security@opencap.com
- Developer docs: https://opencapstack.com/developers
