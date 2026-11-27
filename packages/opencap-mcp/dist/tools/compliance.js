import { z } from 'zod';
import { confirmField, confirmationRequired, RISK } from '../confirm.js';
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
export const complianceTools = [
    {
        name: 'get_83b_status',
        description: 'Check 83(b) election filing status for all equity grants. ' +
            'Shows deadlines, days remaining, and urgency level for each grant.',
        inputSchema: z.object({
            companyId: z.string().describe('Company ID to check 83(b) status for'),
        }),
        handler: async (input, client) => {
            const { data } = await client.get('/api/v1/compliance/83b-status', {
                params: { companyId: input.companyId },
            });
            const grants = data?.data ?? data?.grants ?? data;
            if (Array.isArray(grants) && grants.length > 0) {
                const header = 'Grant ID | Stakeholder | Status | Deadline | Days Left | Urgency';
                const separator = '--- | --- | --- | --- | --- | ---';
                const rows = grants.map((g) => {
                    const id = g.grantId ?? g.row_id ?? g._id ?? 'N/A';
                    const name = g.stakeholderName ?? g.name ?? 'N/A';
                    const status = g.filingStatus ?? g.status ?? 'unknown';
                    const deadline = g.deadline ?? g.filingDeadline ?? 'N/A';
                    const daysLeft = g.daysRemaining ?? g.daysLeft ?? 'N/A';
                    const urgency = g.urgency ?? g.urgencyLevel ?? 'N/A';
                    return `${id} | ${name} | ${status} | ${deadline} | ${daysLeft} | ${urgency}`;
                });
                return {
                    content: [
                        {
                            type: 'text',
                            text: `83(b) Election Status for company ${input.companyId}:\n\n${header}\n${separator}\n${rows.join('\n')}\n\nRaw data:\n${JSON.stringify(grants, null, 2)}`,
                        },
                    ],
                };
            }
            return {
                content: [
                    {
                        type: 'text',
                        text: `83(b) Election Status for company ${input.companyId}:\n\n${JSON.stringify(grants, null, 2)}`,
                    },
                ],
            };
        },
    },
    {
        name: 'send_83b_reminder',
        description: 'Send an 83(b) deadline reminder email to a stakeholder. ' +
            'Optionally target a specific grant. ' +
            'This SENDS A REAL EMAIL to a person about a statutory tax deadline and cannot be '
            + 'recalled, so it requires explicit user confirmation: call with confirm: true only '
            + 'after the user has approved contacting this specific stakeholder.',
        inputSchema: z.object({
            confirm: confirmField,
            stakeholderId: z.string().describe('Stakeholder ID to send the reminder to'),
            grantId: z.string().optional().describe('Specific equity grant ID (optional — sends for all grants if omitted)'),
        }),
        handler: async (input, client) => {
            // Issue #1532: gate BEFORE the send. The "all grants" case is spelled
            // out because omitting grantId silently widens the blast radius from
            // one grant to every grant the stakeholder holds.
            if (input.confirm !== true) {
                return confirmationRequired(`email an 83(b) deadline reminder to stakeholder ${input.stakeholderId}`
                    + (input.grantId ? ` for grant ${input.grantId}` : ' for ALL of their grants'), RISK.SENDS_EMAIL);
            }
            // `confirm` is a control flag for this layer, not part of the request.
            const { confirm: _confirm, ...payload } = input;
            const { data } = await client.post('/api/v1/compliance/83b-remind', payload);
            const result = data?.data ?? data;
            return {
                content: [
                    {
                        type: 'text',
                        text: `83(b) reminder sent successfully to stakeholder ${input.stakeholderId}.\n${JSON.stringify(result, null, 2)}`,
                    },
                ],
            };
        },
    },
];
//# sourceMappingURL=compliance.js.map