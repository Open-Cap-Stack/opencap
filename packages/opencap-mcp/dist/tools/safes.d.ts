import { type ToolDefinition } from '../types.js';
/**
 * Issue #1532: the two write tools here are gated.
 *
 * A SAFE is a security. The PRD rule #767 quotes in capitals names this case
 * explicitly — "reconcile_capital_transaction (or ANY TOOL THAT
 * CREATES/MODIFIES A SECURITY) MUST require explicit user confirmation before
 * executing ... No silent agent-driven capitalization changes." #767 applied
 * the convention only to the two reconciliation tools it was adding, so
 * create_safe and update_safe stayed ungated despite being the rule's own
 * stated bar. #1532's sweep found them.
 */
export declare const safeTools: ToolDefinition[];
//# sourceMappingURL=safes.d.ts.map