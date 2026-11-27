import { type ToolDefinition } from '../types.js';
/**
 * Issue #1532: send_83b_reminder is gated.
 *
 * It does not touch the cap table, so it is outside the letter of the PRD's
 * "creates/modifies a security" rule — but it sends an EMAIL TO A REAL PERSON
 * about a statutory 83(b) filing deadline, and an email cannot be recalled.
 * An LLM that decides on its own to remind a stakeholder has contacted a
 * third party on the company's behalf about their tax position. That is a
 * side effect in the world, not in a database, and no undo exists.
 */
export declare const complianceTools: ToolDefinition[];
//# sourceMappingURL=compliance.d.ts.map