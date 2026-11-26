/**
 * Regression test for issue #1079
 *
 * routes/v1/mcpRoutes.js's GET /sse handler wrote the connecting caller's own
 * bearer token to process.env.OPENCAP_API_KEY on every request:
 *
 *   process.env.OPENCAP_API_KEY = token;   // :88
 *   const client = createClient(token);    // :89 — token already threaded here
 *
 * process.env is process-wide global state. In a Node server handling
 * concurrent tenants this is a race: tenant A opens an SSE connection, tenant B
 * opens one before A's long-lived session finishes, and the global is silently
 * overwritten to B's token while A's session is still in flight.
 *
 * It was not exploitable at the time of the fix, because nothing on the SSE
 * path reads that variable — getApiKey() (packages/opencap-mcp/src/auth.ts) is
 * called from exactly one place, index.ts, the stdio CLI entrypoint. The write
 * was a leftover from adapting the stdio tool (which legitimately sources its
 * key from env) to the multi-tenant HTTP server.
 *
 * The hazard is that it is a latent landmine: any future edit adding
 * `process.env.OPENCAP_API_KEY` as a convenience fallback — a natural thing to
 * reach for, since auth.ts already exports getApiKey() for exactly that — would
 * silently convert this into a cross-tenant credential leak. The token is
 * already correctly passed as a parameter everywhere it is needed, so the write
 * buys nothing.
 *
 * This test pins the absence of the global write. It deliberately asserts on
 * the source rather than by booting an SSE session, because the property being
 * protected is "this handler must never write the caller's token to global
 * state" — a statement about the code, which stays true regardless of whether
 * the MCP dist package happens to be built in the test environment. A
 * behavioural test would need the compiled ESM package present and would pass
 * vacuously (503, before reaching line 88) when it is absent.
 */

const fs = require('fs');
const path = require('path');

const ROUTE_FILE = path.join(__dirname, '../../routes/v1/mcpRoutes.js');

describe('mcpRoutes SSE handler does not write the caller token to process.env (#1079)', () => {
  const source = fs.readFileSync(ROUTE_FILE, 'utf8');

  it('never assigns to process.env.OPENCAP_API_KEY', () => {
    // Matches `process.env.OPENCAP_API_KEY =` and the bracket form
    // `process.env['OPENCAP_API_KEY'] =`, allowing arbitrary whitespace.
    const assignment =
      /process\.env\s*(?:\.\s*OPENCAP_API_KEY|\[\s*['"`]OPENCAP_API_KEY['"`]\s*\])\s*=[^=]/;

    expect(source).not.toMatch(assignment);
  });

  it('does not assign the caller token into any process.env key', () => {
    // Broader guard: the specific variable name is not the point — writing any
    // per-request credential to global state is. Catches a rename.
    const anyEnvWrite = /process\.env\s*(?:\.\s*\w+|\[[^\]]+\])\s*=\s*token\b/;

    expect(source).not.toMatch(anyEnvWrite);
  });

  it('still threads the token to createClient as a parameter', () => {
    // The fix is a deletion, so guard against deleting the line that actually
    // carries the token to the MCP client — that would break auth outright
    // rather than harden it.
    expect(source).toMatch(/createClient\(\s*token\s*\)/);
  });
});
