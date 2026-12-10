import { z } from 'zod';
import { coerceInt, coerceFloat } from '../schema.js';
import { confirmField, confirmationRequired, RISK, usd } from '../confirm.js';
/**
 * Issue #1532: the two write tools here are gated.
 *
 * An equity grant is a security issued to a person, and update_equity_grant
 * can set status to `cancelled` or `exercised` — destroying or consuming
 * somebody's equity. Both sit squarely inside the PRD rule #767 quotes: "any
 * tool that creates/modifies a security MUST require explicit user
 * confirmation ... No silent agent-driven capitalization changes."
 */
export const equityGrantTools = [
    {
        name: 'list_equity_grants',
        description: 'List all equity grants (options, RSAs, RSUs, etc.) for a company. ' +
            'The ID field to use in follow-up get/update calls is `grantId`, not `_id`.',
        inputSchema: z.object({
            companyId: z.string().describe('Company ID'),
            limit: coerceInt('Max results to return').optional().default(50),
        }),
        handler: async (input, client) => {
            const { data } = await client.get('/api/v1/equity-grants', { params: input });
            const grants = data.grants ?? data;
            return {
                content: [{ type: 'text', text: JSON.stringify(grants, null, 2) }],
            };
        },
    },
    {
        name: 'get_equity_grant',
        description: 'Get details for a specific equity grant by ID. ' +
            'Use the `grantId` field from `list_equity_grants`, not the `_id` field.',
        inputSchema: z.object({
            id: z
                .string()
                .describe('Grant ID — use the `grantId` field from list_equity_grants, not `_id`'),
        }),
        handler: async (input, client) => {
            const { data } = await client.get(`/api/v1/equity-grants/${input.id}`);
            return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        },
    },
    {
        name: 'create_equity_grant',
        description: 'Create a new equity grant for an employee or advisor. ' +
            'Use the `grantId` field from list_equity_grants for follow-up operations, not the `_id` field. ' +
            'This ISSUES A SECURITY to a person and requires explicit user confirmation: '
            + 'call with confirm: true only after the user has approved these exact terms.',
        inputSchema: z.object({
            confirm: confirmField,
            companyId: z.string().describe('Company ID'),
            employeeId: z
                .string()
                .describe('Stakeholder ID of the grantee — use the `row_id` from list_stakeholders'),
            equityPlanId: z
                .string()
                .describe('Equity plan ID — use the `row_id` from list_equity_plans'),
            grantType: z
                .enum(['ISO', 'NSO', 'RSA', 'RSU', 'SAR', 'phantom'])
                .describe('Type of equity grant'),
            numberOfShares: coerceInt('Number of shares in this grant'),
            grantDate: z.string().describe('Grant date in ISO 8601 format (YYYY-MM-DD)'),
            vestingStartDate: z
                .string()
                .optional()
                .describe('Vesting start date in ISO 8601 format (YYYY-MM-DD). Defaults to grantDate.'),
            strikePrice: coerceFloat('Exercise/strike price per share in USD (required for options)').optional(),
            vestingSchedule: z
                .object({
                totalMonths: coerceInt('Total vesting period in months'),
                cliffMonths: coerceInt('Cliff period in months'),
            })
                .optional()
                .describe('Vesting schedule for this grant. Overrides the equity plan default.'),
            notes: z.string().optional().describe('Free-text notes about this grant'),
        }),
        handler: async (input, client) => {
            // Issue #1532: gate BEFORE the POST. Share count and strike price are
            // named in the prompt because they are the two numbers a model is most
            // likely to infer rather than be told, and the two that decide what the
            // grant is actually worth.
            if (input.confirm !== true) {
                return confirmationRequired(`issue a ${input.grantType} grant of `
                    + `${input.numberOfShares.toLocaleString('en-US')} shares to stakeholder `
                    + `${input.employeeId} at company ${input.companyId} under plan ${input.equityPlanId}`
                    + (input.strikePrice != null ? ` at a strike price of ${usd(input.strikePrice)}` : '')
                    + `, dated ${input.grantDate}`, RISK.SECURITY);
            }
            // `confirm` is a control flag for this layer, not a field of the grant.
            const { confirm: _confirm, ...payload } = input;
            const { data: created } = await client.post('/api/v1/equity-grants', payload);
            const id = created?.data?.grantId ?? created?.grantId ?? created?.data?.row_id ?? created?.row_id ?? created?._id;
            try {
                const { data: confirmed } = await client.get(`/api/v1/equity-grants/${id}`);
                const record = confirmed?.data ?? confirmed;
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Equity grant created and confirmed:\ngrantId: ${record.grantId ?? id}\nstatus: ${record.status ?? 'unknown'}\ncompanyId: ${record.companyId ?? input.companyId}\nemployeeId: ${record.employeeId ?? input.employeeId}\n\nFull record:\n${JSON.stringify(record, null, 2)}`,
                        },
                    ],
                };
            }
            catch {
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Equity grant created (note: could not confirm persisted state — verify with get_equity_grant):\n${JSON.stringify(created?.data ?? created, null, 2)}`,
                        },
                    ],
                };
            }
        },
    },
    {
        name: 'update_equity_grant',
        description: 'Update the status of an equity grant (e.g. approve, cancel, mark as exercised). ' +
            'Use the `grantId` field from `list_equity_grants`, not the `_id` field. ' +
            'This MODIFIES A SECURITY — setting status to "cancelled" destroys someone\'s equity — '
            + 'and requires explicit user confirmation: call with confirm: true only after the user '
            + 'has approved this specific change.',
        inputSchema: z.object({
            confirm: confirmField,
            id: z
                .string()
                .describe('Grant ID — use the `grantId` field from list_equity_grants, not `_id`'),
            status: z
                .enum(['pending', 'approved', 'active', 'exercised', 'cancelled', 'expired'])
                .describe('New status for the grant'),
        }),
        handler: async (input, client) => {
            const { confirm, id, ...body } = input;
            // Issue #1532: gate BEFORE the PATCH. The target status is spelled out
            // because "cancelled" and "approved" are a one-word difference in the
            // call and the difference between preserving and destroying equity.
            if (confirm !== true) {
                return confirmationRequired(`set equity grant ${id} to status "${input.status}"`, RISK.SECURITY);
            }
            await client.patch(`/api/v1/equity-grants/${id}/status`, body);
            try {
                const { data: confirmed } = await client.get(`/api/v1/equity-grants/${id}`);
                const record = confirmed?.data ?? confirmed;
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Equity grant updated and confirmed:\ngrantId: ${record.grantId ?? id}\nstatus: ${record.status ?? input.status}\ncompanyId: ${record.companyId ?? 'unknown'}\n\nFull record:\n${JSON.stringify(record, null, 2)}`,
                        },
                    ],
                };
            }
            catch {
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Equity grant updated (note: could not confirm persisted state — verify with get_equity_grant):\nID: ${id}`,
                        },
                    ],
                };
            }
        },
    },
    {
        name: 'get_vesting_schedule',
        description: 'Get the full vesting schedule for a specific equity grant — shows each vesting event, ' +
            'cliff date, and cumulative shares vested over time. ' +
            'Use the `grantId` field from `list_equity_grants`, not the `_id` field.',
        inputSchema: z.object({
            id: z
                .string()
                .describe('Grant ID — use the `grantId` field from list_equity_grants, not `_id`'),
        }),
        handler: async (input, client) => {
            const { data } = await client.get(`/api/v1/equity-grants/${input.id}/vesting`);
            return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        },
    },
    // ---------------------------------------------------------------------------
    // Issue #2276 (P1): grant-from-template, option exercise, per-employee view.
    // ---------------------------------------------------------------------------
    {
        name: 'list_grant_templates',
        description: 'List the built-in equity-grant templates (e.g. "Standard ISO - 4 Year Vesting"). '
            + 'Each template carries a grant type and a default vesting schedule. Use a template '
            + 'name with create_grant_from_template.',
        inputSchema: z.object({}),
        handler: async (_input, client) => {
            const { data } = await client.get('/api/v1/equity-grants/templates');
            const templates = data.templates ?? data;
            return { content: [{ type: 'text', text: JSON.stringify(templates, null, 2) }] };
        },
    },
    {
        name: 'create_grant_from_template',
        description: 'Create an equity grant from a named template — the template supplies the grant type, '
            + 'vesting schedule, and post-termination exercise window, so you only provide the '
            + 'grantee, plan, share count, and grant date. Get template names from list_grant_templates. '
            + 'This ISSUES A SECURITY to a person and requires explicit user confirmation: '
            + 'call with confirm: true only after the user has approved these exact terms.',
        inputSchema: z.object({
            confirm: confirmField,
            templateName: z
                .string()
                .describe('Template name — must match one from list_grant_templates exactly'),
            companyId: z.string().describe('Company ID'),
            employeeId: z
                .string()
                .describe('Stakeholder ID of the grantee — use the `row_id` from list_stakeholders'),
            equityPlanId: z
                .string()
                .describe('Equity plan ID — use the `row_id` from list_equity_plans'),
            numberOfShares: coerceInt('Number of shares in this grant'),
            grantDate: z.string().describe('Grant date in ISO 8601 format (YYYY-MM-DD)'),
            strikePrice: coerceFloat('Exercise/strike price per share in USD (required for options)').optional(),
            notes: z.string().optional().describe('Free-text notes about this grant'),
        }),
        handler: async (input, client) => {
            if (input.confirm !== true) {
                return confirmationRequired(`issue a grant of ${input.numberOfShares.toLocaleString('en-US')} shares to stakeholder `
                    + `${input.employeeId} at company ${input.companyId} using template "${input.templateName}"`
                    + (input.strikePrice != null ? ` at a strike price of ${usd(input.strikePrice)}` : '')
                    + `, dated ${input.grantDate}`, RISK.SECURITY);
            }
            const { confirm: _confirm, ...payload } = input;
            const { data: created } = await client.post('/api/v1/equity-grants/from-template', payload);
            const record = created?.data ?? created;
            const id = record?.grantId ?? record?.row_id ?? record?._id;
            return {
                content: [
                    {
                        type: 'text',
                        text: `Equity grant created from template "${input.templateName}":\n`
                            + `grantId: ${id ?? 'unknown'}\n`
                            + `status: ${record?.status ?? 'unknown'}\n\n`
                            + JSON.stringify(record, null, 2),
                    },
                ],
            };
        },
    },
    {
        name: 'exercise_grant',
        description: 'Exercise (all or part of) an option grant — the holder pays the strike price and '
            + 'converts vested options into shares. Use the `grantId` from list_equity_grants. '
            + 'This CONSUMES a security and records a capitalization change, so it requires explicit '
            + 'user confirmation: call with confirm: true only after the user has approved exercising '
            + 'this specific number of shares.',
        inputSchema: z.object({
            confirm: confirmField,
            id: z
                .string()
                .describe('Grant ID — use the `grantId` field from list_equity_grants, not `_id`'),
            sharesToExercise: coerceInt('Number of (vested) shares to exercise — must be positive'),
            paymentMethod: z
                .string()
                .optional()
                .describe('How the exercise is paid for (e.g. "cash", "cashless")'),
            notes: z.string().optional().describe('Free-text notes about this exercise'),
        }),
        handler: async (input, client) => {
            if (input.confirm !== true) {
                return confirmationRequired(`exercise ${input.sharesToExercise.toLocaleString('en-US')} shares of equity grant ${input.id}`, RISK.SECURITY);
            }
            const { confirm: _confirm, id, ...body } = input;
            const { data } = await client.post(`/api/v1/equity-grants/${id}/exercise`, body);
            return {
                content: [
                    {
                        type: 'text',
                        text: `Exercise recorded for grant ${id} `
                            + `(${input.sharesToExercise.toLocaleString('en-US')} shares):\n\n`
                            + JSON.stringify(data?.data ?? data, null, 2),
                    },
                ],
            };
        },
    },
    {
        name: 'get_exercise_request',
        description: 'Get a specific option-exercise request by its ID, including status and tax details. '
            + 'Use the ID from an exercise workflow (e.g. the response of exercise_grant or a '
            + 'company/grant exercise listing).',
        inputSchema: z.object({
            id: z.string().describe('Exercise request ID'),
        }),
        handler: async (input, client) => {
            const { data } = await client.get(`/api/v1/exercise-requests/${input.id}`);
            return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        },
    },
    {
        name: 'list_exercise_requests',
        description: 'List option-exercise requests for a company. Returns each request\'s grant, '
            + 'share count, status, and timestamps.',
        inputSchema: z.object({
            companyId: z.string().describe('Company ID'),
        }),
        handler: async (input, client) => {
            const { data } = await client.get(`/api/v1/exercise-requests/company/${input.companyId}`);
            const requests = data.exerciseRequests ?? data.requests ?? data;
            return { content: [{ type: 'text', text: JSON.stringify(requests, null, 2) }] };
        },
    },
    {
        name: 'get_employee_grants',
        description: 'Get all equity grants belonging to a specific employee/stakeholder (admin/founder view — '
            + 'unlike get_my_equity, this is for looking up anyone). Use the stakeholder `row_id`.',
        inputSchema: z.object({
            employeeId: z
                .string()
                .describe('Stakeholder ID of the employee — use the `row_id` from list_stakeholders'),
        }),
        handler: async (input, client) => {
            const { data } = await client.get(`/api/v1/equity-grants/employee/${input.employeeId}`);
            const grants = data.grants ?? data;
            return { content: [{ type: 'text', text: JSON.stringify(grants, null, 2) }] };
        },
    },
    {
        name: 'get_employee_grant_summary',
        description: 'Get a summary of an employee\'s equity position — total granted, vested, exercised, and '
            + 'outstanding across all their grants. Use the stakeholder `row_id`.',
        inputSchema: z.object({
            employeeId: z
                .string()
                .describe('Stakeholder ID of the employee — use the `row_id` from list_stakeholders'),
        }),
        handler: async (input, client) => {
            const { data } = await client.get(`/api/v1/equity-grants/employee/${input.employeeId}/summary`);
            return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        },
    },
];
//# sourceMappingURL=equityGrants.js.map