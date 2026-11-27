import { z } from 'zod';
import { coerceInt, coerceFloat } from '../schema.js';
import { confirmField, confirmationRequired, RISK } from '../confirm.js';
/**
 * Issue #1532: create_share_class is gated. A share class IS the definition of
 * a security — the PRD rule #767 quotes applies as directly here as anywhere:
 * "any tool that creates/modifies a security MUST require explicit user
 * confirmation ... No silent agent-driven capitalization changes."
 */
export const shareClassTools = [
    {
        name: 'list_share_classes',
        description: 'List all share classes defined in the cap table (e.g. Common, Series A Preferred). ' +
            'The ID field to use in follow-up get calls is `row_id`.',
        inputSchema: z.object({
            companyId: z.string().optional().describe('Filter by company ID'),
            limit: coerceInt('Max results to return').optional().default(50),
        }),
        handler: async (input, client) => {
            const { data } = await client.get('/api/v1/share-classes', { params: input });
            const shareClasses = data.shareClasses ?? data;
            return {
                content: [{ type: 'text', text: JSON.stringify(shareClasses, null, 2) }],
            };
        },
    },
    {
        name: 'get_share_class',
        description: 'Get details for a specific share class by ID. Use the `row_id` field from `list_share_classes`.',
        inputSchema: z.object({
            id: z.string().describe('Share class ID — use the `row_id` field from list_share_classes'),
        }),
        handler: async (input, client) => {
            const { data } = await client.get(`/api/v1/share-classes/${input.id}`);
            return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        },
    },
    {
        name: 'create_share_class',
        description: 'Create a new share class (e.g. Series B Preferred). '
            + 'This DEFINES A SECURITY on the cap table and requires explicit user confirmation: '
            + 'call with confirm: true only after the user has approved these exact terms.',
        inputSchema: z.object({
            confirm: confirmField,
            name: z.string().describe('Share class name, e.g. "Series A Preferred"'),
            classType: z
                .enum(['common', 'preferred', 'restricted_common', 'founders'])
                .describe('Type of share class'),
            authorizedShares: coerceInt('Total number of authorized shares').refine((v) => v > 0, { message: 'authorizedShares must be a positive integer' }),
            parValue: coerceFloat('Par value per share in USD').optional(),
            companyId: z.string().describe('Company ID this share class belongs to'),
            liquidationPreference: coerceFloat('Liquidation preference multiplier (e.g. 1 for 1x)')
                .optional(),
            participationRights: z
                .enum(['none', 'full', 'capped'])
                .optional()
                .describe('Participation rights type'),
        }),
        handler: async (input, client) => {
            // Issue #1532: gate BEFORE the POST. authorizedShares is named in the
            // prompt because it is the number that dilutes everyone, and it is the
            // easiest field for a model to infer rather than be told.
            if (input.confirm !== true) {
                const extras = [
                    input.liquidationPreference != null
                        ? `${input.liquidationPreference}x liquidation preference`
                        : null,
                    input.participationRights ? `${input.participationRights} participation` : null,
                ].filter(Boolean).join(', ');
                return confirmationRequired(`create share class "${input.name}" (${input.classType}) at company ${input.companyId} `
                    + `with ${input.authorizedShares.toLocaleString('en-US')} authorized shares`
                    + (extras ? `, ${extras}` : ''), RISK.SECURITY);
            }
            // `confirm` is a control flag for this layer, not a field of the class.
            const { confirm: _confirm, ...payload } = input;
            const { data: created } = await client.post('/api/v1/share-classes', payload);
            const id = created?.data?.row_id ?? created?.row_id ?? created?._id;
            try {
                const { data: confirmed } = await client.get(`/api/v1/share-classes/${id}`);
                const record = confirmed?.data ?? confirmed;
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Share class created and confirmed:\nrow_id: ${record.row_id ?? id}\nname: ${record.name ?? input.name}\nclassType: ${record.classType ?? input.classType}\ncompanyId: ${record.companyId ?? input.companyId}\n\nFull record:\n${JSON.stringify(record, null, 2)}`,
                        },
                    ],
                };
            }
            catch {
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Share class created (note: could not confirm persisted state — verify with get_share_class):\n${JSON.stringify(created?.data ?? created, null, 2)}`,
                        },
                    ],
                };
            }
        },
    },
];
//# sourceMappingURL=shareClasses.js.map