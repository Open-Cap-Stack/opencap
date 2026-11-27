import { type ToolDefinition } from '../types.js';
/**
 * Issue #1532: the two write tools here are gated.
 *
 * An equity grant is a security issued to a person, and update_equity_grant
 * can set status to `cancelled` or `exercised` — destroying or consuming
 * somebody's equity. Both sit squarely inside the PRD rule #767 quotes: "any
 * tool that creates/modifies a security MUST require explicit user
 * confirmation ... No silent agent-driven capitalization changes."
 */
export declare const equityGrantTools: ToolDefinition[];
//# sourceMappingURL=equityGrants.d.ts.map