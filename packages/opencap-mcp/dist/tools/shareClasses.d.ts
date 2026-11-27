import { type ToolDefinition } from '../types.js';
/**
 * Issue #1532: create_share_class is gated. A share class IS the definition of
 * a security — the PRD rule #767 quotes applies as directly here as anywhere:
 * "any tool that creates/modifies a security MUST require explicit user
 * confirmation ... No silent agent-driven capitalization changes."
 */
export declare const shareClassTools: ToolDefinition[];
//# sourceMappingURL=shareClasses.d.ts.map