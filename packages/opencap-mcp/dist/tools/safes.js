import { z } from 'zod';
import { coerceFloat, coerceBool, coerceInt } from '../schema.js';
import { confirmField, confirmationRequired, RISK, usd } from '../confirm.js';
import { formatMcpError } from '../errors.js';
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
export const safeTools = [
    {
        name: 'list_safes',
        description: 'List all SAFE (Simple Agreement for Future Equity) instruments in the cap table. ' +
            'The ID field to use in follow-up get/update calls is `safeId` (e.g. `safe_xxx`), not `_id`.',
        inputSchema: z.object({
            companyId: z.string().optional().describe('Filter by company ID'),
            investorId: z.string().optional().describe('Filter by investor stakeholder ID'),
            limit: coerceInt('Max results to return').optional().default(50),
        }),
        handler: async (input, client) => {
            const { data } = await client.get('/api/v1/safes', { params: input });
            const safes = data.safes ?? data;
            return {
                content: [{ type: 'text', text: JSON.stringify(safes, null, 2) }],
            };
        },
    },
    {
        name: 'get_safe',
        description: 'Get details for a specific SAFE instrument by ID. Use the `safeId` field (e.g. `safe_xxx`) from `list_safes`, not the `_id` field.',
        inputSchema: z.object({
            id: z.string().describe('SAFE ID — use the `safeId` field from list_safes, not `_id`'),
        }),
        handler: async (input, client) => {
            const { data } = await client.get(`/api/v1/safes/${input.id}`);
            return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        },
    },
    {
        name: 'create_safe',
        description: 'Record a new SAFE instrument (e.g. post-money SAFE from a YC-style round). '
            + 'This CREATES A SECURITY on the cap table and requires explicit user confirmation: '
            + 'call with confirm: true only after the user has approved these exact terms.',
        inputSchema: z.object({
            confirm: confirmField,
            investmentAmount: coerceFloat('Investment amount in USD'),
            valuationCap: coerceFloat('Valuation cap in USD (for valuation cap SAFEs)')
                .optional(),
            discountRate: coerceFloat('Discount rate percentage (e.g. 20 for 20%)')
                .optional(),
            safeType: z
                .enum(['post-money', 'pre-money', 'mfn'])
                .describe('Type of SAFE'),
            investorId: z.string().describe('Stakeholder ID of the investor'),
            companyId: z.string().describe('Company ID'),
            investmentDate: z.string().describe('Investment date in ISO 8601 format (YYYY-MM-DD)'),
            proRataRights: coerceBool('Whether the investor has pro-rata rights')
                .optional()
                .default(false),
        }),
        handler: async (input, client) => {
            // Issue #1532: gate BEFORE the POST. The terms are named in the prompt
            // because a user asked to approve "a SAFE" has not meaningfully
            // approved a $250,000 one at a $5M cap.
            if (input.confirm !== true) {
                const terms = [
                    input.valuationCap ? `${usd(input.valuationCap)} cap` : null,
                    input.discountRate != null ? `${input.discountRate}% discount` : null,
                ].filter(Boolean).join(', ');
                return confirmationRequired(`record a ${input.safeType} SAFE of ${usd(input.investmentAmount)} `
                    + `from investor ${input.investorId} at company ${input.companyId}`
                    + (terms ? ` (${terms})` : '')
                    + `, dated ${input.investmentDate}`, RISK.SECURITY);
            }
            // `confirm` is a control flag for this layer, not a field of the SAFE.
            const { confirm: _confirm, ...payload } = input;
            const { data: created } = await client.post('/api/v1/safes', payload);
            const id = created?.data?.safeId ?? created?.safeId ?? created?.data?.row_id ?? created?.row_id ?? created?._id;
            try {
                const { data: confirmed } = await client.get(`/api/v1/safes/${id}`);
                const record = confirmed?.data ?? confirmed;
                return {
                    content: [
                        {
                            type: 'text',
                            text: `SAFE created and confirmed:\nsafeId: ${record.safeId ?? id}\nstatus: ${record.status ?? 'unknown'}\ncompanyId: ${record.companyId ?? input.companyId}\n\nFull record:\n${JSON.stringify(record, null, 2)}`,
                        },
                    ],
                };
            }
            catch {
                return {
                    content: [
                        {
                            type: 'text',
                            text: `SAFE created (note: could not confirm persisted state — verify with get_safe):\n${JSON.stringify(created?.data ?? created, null, 2)}`,
                        },
                    ],
                };
            }
        },
    },
    {
        name: 'update_safe',
        description: 'Update an existing SAFE instrument (e.g. change status, record conversion). ' +
            'Use the `safeId` field (e.g. `safe_xxx`) from `list_safes`, not the `_id` field. ' +
            'When `status` is provided, uses the dedicated status-transition endpoint (PATCH /safes/:id/status). ' +
            'Non-status fields use the generic PUT endpoint. ' +
            'This MODIFIES A SECURITY on the cap table and requires explicit user confirmation: '
            + 'call with confirm: true only after the user has approved this specific change.',
        inputSchema: z.object({
            confirm: confirmField,
            id: z.string().describe('SAFE ID — use the `safeId` field from list_safes, not `_id`'),
            status: z
                .enum(['draft', 'sent', 'fully_signed', 'funded', 'converted', 'cancelled', 'expired'])
                .optional()
                .describe('New status for the SAFE (uses dedicated status-transition endpoint)'),
            reason: z
                .string()
                .optional()
                .describe('Reason for the status change (used only when status is provided)'),
            conversionDate: z
                .string()
                .optional()
                .describe('Conversion date in ISO 8601 format (YYYY-MM-DD)'),
            convertedShareClassId: z
                .string()
                .optional()
                .describe('Share class ID that this SAFE converted into'),
            convertedShares: coerceInt('Number of shares issued upon conversion').optional(),
        }),
        handler: async (input, client) => {
            const { confirm, id, status, reason, ...rest } = input;
            // Issue #1532: gate BEFORE either write. Note this handler can make TWO
            // writes (a status PATCH and a field PUT), so the gate has to sit above
            // both — refusing between them would leave a half-applied change.
            if (confirm !== true) {
                const changes = [
                    status ? `set status to "${status}"${reason ? ` (reason: ${reason})` : ''}` : null,
                    ...Object.entries(rest).map(([k, v]) => `set ${k} to ${String(v)}`),
                ].filter(Boolean);
                return confirmationRequired(`update SAFE ${id}: ${changes.length ? changes.join('; ') : 'no field changes supplied'}`, RISK.SECURITY);
            }
            // Issue #1582: these are TWO writes with no transaction and no rollback,
            // so each needs its own error handling — otherwise a failure on the
            // SECOND one propagates as a bare `Tool error: …`, which reads exactly
            // like "nothing happened" while the status change has already landed on
            // the backend.
            //
            // The concrete case: { status: 'converted', convertedShareClassId,
            // convertedShares }. If the field PUT is rejected (a share class that
            // does not exist, say), the SAFE is left `converted` with no conversion
            // share class and no share count — worse than either a clean success or
            // a clean failure, and the user who approved "convert this SAFE into
            // 50,000 shares" was told only that it errored.
            //
            // This is NOT a gap in #1532's confirmation gate above, which correctly
            // refuses before either write. It is about what happens after
            // confirmation is granted.
            let statusApplied = false;
            if (status) {
                try {
                    await client.patch(`/api/v1/safes/${id}/status`, { status, reason });
                    statusApplied = true;
                }
                catch (error) {
                    // First write failed, so nothing was applied. A genuine no-op, and
                    // it must not warn about a partial state it did not create.
                    return {
                        content: [
                            {
                                type: 'text',
                                text: `SAFE ${id} was NOT updated. The status change failed: ${formatMcpError(error)}`,
                            },
                        ],
                        isError: true,
                    };
                }
            }
            const hasNonStatusFields = Object.keys(rest).length > 0;
            if (hasNonStatusFields) {
                try {
                    await client.put(`/api/v1/safes/${id}`, rest);
                }
                catch (error) {
                    const fields = Object.keys(rest).join(', ');
                    // The half-applied case. Name what DID land, name why the rest did
                    // not, and say what to do — a generic error here is the bug.
                    return {
                        content: [
                            {
                                type: 'text',
                                text: statusApplied
                                    ? `SAFE ${id} is PARTIALLY UPDATED and may need manual review.\n\n`
                                        + `Applied: status was changed to "${status}".\n`
                                        + `NOT applied: ${fields}.\n`
                                        + `Reason: ${formatMcpError(error)}\n\n`
                                        + `Verify the current state with get_safe before retrying, `
                                        + `so the status change is not applied twice.`
                                    : `SAFE ${id} was NOT updated. The field update failed: ${formatMcpError(error)}`,
                            },
                        ],
                        isError: true,
                    };
                }
            }
            // Always re-fetch to return confirmed persisted state
            try {
                const { data: confirmed } = await client.get(`/api/v1/safes/${id}`);
                const record = confirmed?.data ?? confirmed;
                return {
                    content: [
                        {
                            type: 'text',
                            text: `SAFE updated and confirmed:\nsafeId: ${record.safeId ?? id}\nstatus: ${record.status ?? 'unknown'}\ncompanyId: ${record.companyId ?? 'unknown'}\n\nFull record:\n${JSON.stringify(record, null, 2)}`,
                        },
                    ],
                };
            }
            catch {
                return {
                    content: [
                        {
                            type: 'text',
                            text: `SAFE updated (note: could not confirm persisted state — verify with get_safe):\nID: ${id}`,
                        },
                    ],
                };
            }
        },
    },
];
//# sourceMappingURL=safes.js.map