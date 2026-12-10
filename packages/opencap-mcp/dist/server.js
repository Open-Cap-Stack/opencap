/**
 * MCP server setup and tool registration.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema, } from '@modelcontextprotocol/sdk/types.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { stakeholderTools } from './tools/stakeholders.js';
import { shareClassTools } from './tools/shareClasses.js';
import { equityPlanTools } from './tools/equityPlans.js';
import { safeTools } from './tools/safes.js';
import { documentTools } from './tools/documents.js';
import { valuationTools } from './tools/valuations.js';
import { dilutionTools } from './tools/dilution.js';
import { waterfallTools } from './tools/waterfall.js';
import { financialReportTools } from './tools/financialReports.js';
import { equityGrantTools } from './tools/equityGrants.js';
import { metaTools } from './tools/meta.js';
import { portfolioTools } from './tools/portfolio.js';
import { complianceTools } from './tools/compliance.js';
import { exportTools } from './tools/export.js';
import { kycTools } from './tools/kyc.js';
import { mercuryTools } from './tools/mercury.js';
import { boardTools } from './tools/board.js';
import { reconciliationTools } from './tools/reconciliation.js';
import { esopTools } from './tools/esop.js';
import { signatureTools } from './tools/signatures.js';
import { formatMcpError } from './errors.js';
import { getServerVersion } from './version.js';
const ALL_TOOLS = [
    ...metaTools,
    ...stakeholderTools,
    ...shareClassTools,
    ...equityPlanTools,
    ...equityGrantTools,
    ...safeTools,
    ...documentTools,
    ...valuationTools,
    ...dilutionTools,
    ...waterfallTools,
    ...financialReportTools,
    ...portfolioTools,
    ...complianceTools,
    ...exportTools,
    ...kycTools,
    ...mercuryTools,
    ...boardTools,
    // Issue #767: QuickBooks capital reconciliation. Write tools here gate on
    // an explicit `confirm` flag — see tools/reconciliation.ts.
    ...reconciliationTools,
    // Issue #2276: employee-equity lifecycle — bulk import, invites, employee
    // self-service (esop.ts) and the digital-signature suite (signatures.ts).
    // The exercise / grant-from-template / per-employee grant tools live with
    // the rest of the grant tools in equityGrants.ts.
    ...esopTools,
    ...signatureTools,
];
export function createServer(client) {
    const server = new Server({
        name: 'opencap-mcp',
        // Issue #2276: read from package.json so the handshake version can never
        // drift from the published version again (it was pinned at '1.10.0'
        // while the package was already 1.11.0).
        version: getServerVersion(),
    }, {
        capabilities: {
            tools: {},
        },
    });
    // List tools handler
    server.setRequestHandler(ListToolsRequestSchema, async () => {
        const tools = ALL_TOOLS.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: zodToJsonSchema(tool.inputSchema),
        }));
        return { tools };
    });
    // Call tool handler
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const { name, arguments: args } = request.params;
        const tool = ALL_TOOLS.find((t) => t.name === name);
        if (!tool) {
            return {
                content: [{ type: 'text', text: `Unknown tool: ${name}` }],
                isError: true,
            };
        }
        try {
            const parsed = tool.inputSchema.parse(args ?? {});
            const result = await tool.handler(parsed, client);
            return result;
        }
        catch (error) {
            return {
                content: [{ type: 'text', text: `Tool error: ${formatMcpError(error)}` }],
                isError: true,
            };
        }
    });
    return server;
}
// Keep the schema reference to avoid unused-import warnings
void CallToolResultSchema;
export { ALL_TOOLS };
//# sourceMappingURL=server.js.map