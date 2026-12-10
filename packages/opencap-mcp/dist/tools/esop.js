/**
 * Employee-equity LIFECYCLE tools — issue #2276.
 *
 * The package already covers founder-side grant SETUP (create/list/get/update
 * grants, plans, computed vesting, 83(b)). This file adds the employee-facing
 * and onboarding half that the REST API has always exposed but that the README
 * explicitly listed as "Not MCP tools":
 *
 *   - bulk stakeholder import      POST /api/v1/stakeholders/import  (async: 202 + jobId)
 *                                  GET  /api/v1/stakeholders/import/status/:jobId
 *                                  GET  /api/v1/stakeholders/import/template
 *   - employee invitations         POST /api/v1/invites
 *                                  GET  /api/v1/invites
 *   - employee self-service        GET  /api/v1/me/equity
 *                                  GET  /api/v1/me/documents
 *
 * Only `invite_employee` and `import_stakeholders` are writes. The import is a
 * bulk onboarding operation that mints stakeholder rows, and the invite mints a
 * User/invitation that sends an external email — both get the confirmation gate
 * (issue #1532) so an agent cannot onboard a whole team or email people on its
 * own initiative. The read tools (status, template, list_invites, get_my_equity,
 * get_my_documents) are ungated.
 */
import { z } from 'zod';
import { coerceInt } from '../schema.js';
import { confirmField, confirmationRequired, RISK } from '../confirm.js';
/**
 * The roles an invite may carry — mirrors VALID_INVITE_ROLES in
 * controllers/inviteManagementController.js (issue #2273). An invite mints a
 * User, so the role must be a role a User can hold. Keeping the enum here means
 * a bad role is a schema error the model sees up front, not a 400 from prod.
 */
const INVITE_ROLES = [
    'super_admin',
    'admin',
    'founder',
    'investor',
    'manager',
    'employee',
    'client',
    'accountant',
    'service_provider',
];
export const esopTools = [
    {
        name: 'get_import_template',
        description: 'Get the CSV header template for bulk stakeholder import. Returns the exact '
            + 'column headers (and an example row) the import endpoint expects, so a team '
            + 'roster can be shaped correctly before calling import_stakeholders.',
        inputSchema: z.object({}),
        handler: async (_input, client) => {
            const { data } = await client.get('/api/v1/stakeholders/import/template', {
                // The template is served as CSV text, not JSON.
                responseType: 'text',
            });
            return { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] };
        },
    },
    {
        name: 'import_stakeholders',
        description: 'Bulk-import a team of stakeholders from CSV content. The endpoint is ASYNC: '
            + 'it returns 202 Accepted with a `jobId` immediately, then you poll '
            + 'get_import_status with that jobId for progress and the final result. '
            + 'Use get_import_template first to get the exact column headers. '
            + 'This ONBOARDS MANY PEOPLE AT ONCE onto the cap table and requires explicit '
            + 'user confirmation: call with confirm: true only after the user has approved '
            + 'importing this specific roster.',
        inputSchema: z.object({
            confirm: confirmField,
            csvContent: z
                .string()
                .describe('The full CSV content to import, including the header row. '
                + 'Columns must match get_import_template (e.g. '
                + 'firstName,lastName,email,role,type,vestingPeriod,cliffPeriod).'),
            companyId: z
                .string()
                .optional()
                .describe('Company ID to import into. Defaults to the authenticated user\'s company.'),
            filename: z
                .string()
                .optional()
                .default('import.csv')
                .describe('Filename to label the uploaded CSV with (cosmetic).'),
        }),
        handler: async (input, client) => {
            if (input.confirm !== true) {
                const rowCount = Math.max(0, input.csvContent.split(/\r?\n/).filter((line) => line.trim() !== '').length - 1);
                return confirmationRequired(`bulk-import ${rowCount} stakeholder row(s) from CSV`
                    + (input.companyId ? ` into company ${input.companyId}` : '')
                    + ` (async — returns a jobId to poll)`, RISK.CAP_TABLE_RECORD);
            }
            // Multipart upload: the endpoint reads req.file (field name `file`). Use
            // the Node 18+ global FormData/Blob and let axios compute the boundary —
            // override the client's default application/json Content-Type so the
            // header carries the multipart boundary.
            const form = new FormData();
            form.append('file', new Blob([input.csvContent], { type: 'text/csv' }), input.filename);
            if (input.companyId)
                form.append('companyId', input.companyId);
            const { data } = await client.post('/api/v1/stakeholders/import', form, {
                headers: { 'Content-Type': undefined },
            });
            const jobId = data?.jobId ?? data?.data?.jobId;
            return {
                content: [
                    {
                        type: 'text',
                        text: `Import job accepted (async).\n`
                            + (jobId ? `jobId: ${jobId}\n` : '')
                            + `Poll get_import_status with this jobId for progress and the final result.\n\n`
                            + JSON.stringify(data, null, 2),
                    },
                ],
            };
        },
    },
    {
        name: 'get_import_status',
        description: 'Get the status and result of an async bulk stakeholder import job. '
            + 'Use the `jobId` returned by import_stakeholders. Reports progress, counts, '
            + 'and (when finished) the per-row results and any errors.',
        inputSchema: z.object({
            jobId: z.string().describe('Import job ID returned by import_stakeholders'),
        }),
        handler: async (input, client) => {
            const { data } = await client.get(`/api/v1/stakeholders/import/status/${input.jobId}`);
            return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        },
    },
    {
        name: 'list_invites',
        description: 'List all employee/stakeholder invitations for the company — email, role, and '
            + 'status (pending/accepted). The ID field for follow-up calls is `row_id` (or `id`).',
        inputSchema: z.object({
            limit: coerceInt('Max results to return').optional().default(50),
        }),
        handler: async (input, client) => {
            const { data } = await client.get('/api/v1/invites', { params: input });
            const invites = data.invites ?? data;
            return { content: [{ type: 'text', text: JSON.stringify(invites, null, 2) }] };
        },
    },
    {
        name: 'invite_employee',
        description: 'Invite an employee (or other stakeholder) to the company by email. Mints an '
            + 'invitation/User and, for the employee role, triggers an invitation email. '
            + 'This SENDS AN EXTERNAL EMAIL and creates an account invite, so it requires '
            + 'explicit user confirmation: call with confirm: true only after the user has '
            + 'approved inviting this specific person at this role.',
        inputSchema: z.object({
            confirm: confirmField,
            email: z.string().email().describe('Email address to invite'),
            role: z.enum(INVITE_ROLES).describe('Role the invitee will hold once they accept'),
            firstName: z.string().optional().describe('Invitee first name (used in the invite email)'),
            lastName: z.string().optional().describe('Invitee last name (used in the invite email)'),
            companyId: z
                .string()
                .optional()
                .describe('Company ID to invite into. Defaults to the authenticated user\'s company.'),
        }),
        handler: async (input, client) => {
            if (input.confirm !== true) {
                return confirmationRequired(`invite ${input.email} as role "${input.role}"`
                    + (input.companyId ? ` to company ${input.companyId}` : '')
                    + ` (sends an invitation email)`, RISK.SENDS_EMAIL);
            }
            const { confirm: _confirm, ...payload } = input;
            const { data } = await client.post('/api/v1/invites', payload);
            const record = data?.data ?? data;
            return {
                content: [
                    {
                        type: 'text',
                        text: `Invitation sent:\n`
                            + `email: ${record?.email ?? input.email}\n`
                            + `role: ${record?.role ?? input.role}\n`
                            + `status: ${record?.status ?? 'pending'}\n\n`
                            + JSON.stringify(record, null, 2),
                    },
                ],
            };
        },
    },
    {
        name: 'get_my_equity',
        description: 'Employee self-service: get the EQUITY GRANTS belonging to the currently '
            + 'authenticated user (the caller\'s own grants only — not the whole cap table). '
            + 'Use this when a token belongs to an employee checking their own options/RSUs.',
        inputSchema: z.object({}),
        handler: async (_input, client) => {
            const { data } = await client.get('/api/v1/me/equity');
            return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        },
    },
    {
        name: 'get_my_documents',
        description: 'Employee self-service: list the DOCUMENTS available to the currently '
            + 'authenticated user (grant letters, agreements, etc. — the caller\'s own only).',
        inputSchema: z.object({}),
        handler: async (_input, client) => {
            const { data } = await client.get('/api/v1/me/documents');
            return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        },
    },
];
//# sourceMappingURL=esop.js.map