import { z } from 'zod';
export const metaTools = [
    {
        name: 'whoami',
        description: 'Verify your API key is working and return your account details (email, role, companyId). ' +
            'Run this first to confirm your MCP setup is correct.',
        inputSchema: z.object({}),
        handler: async (_input, client) => {
            const { data } = await client.get('/api/v1/auth/me');
            return {
                content: [
                    {
                        type: 'text',
                        text: `Authenticated as:\n${JSON.stringify(data, null, 2)}`,
                    },
                ],
            };
        },
    },
    {
        name: 'list_workflows',
        description: 'Returns step-by-step workflow recipes for common cap table operations. ' +
            'Call this first when starting a new task.',
        inputSchema: z.object({}),
        handler: async () => {
            const workflows = {
                add_advisor_with_equity: {
                    description: 'Add an advisor and issue them an equity grant',
                    steps: [
                        {
                            step: 1,
                            tool: 'create_stakeholder',
                            notes: 'role: advisor. Save the returned row_id.',
                        },
                        {
                            step: 2,
                            tool: 'list_equity_plans',
                            notes: 'Find an existing equity plan, or use create_equity_plan. Save the row_id.',
                        },
                        {
                            step: 3,
                            tool: 'create_equity_grant',
                            notes: 'Use employeeId from step 1, equityPlanId from step 2.',
                        },
                    ],
                },
                record_safe_round: {
                    description: 'Record a SAFE investment from an investor',
                    steps: [
                        {
                            step: 1,
                            tool: 'create_stakeholder',
                            notes: 'role: investor. Save the returned row_id.',
                        },
                        {
                            step: 2,
                            tool: 'create_safe',
                            notes: 'Use stakeholderId from step 1.',
                        },
                    ],
                },
                request_409a_valuation: {
                    description: 'Request a 409A valuation',
                    steps: [
                        {
                            step: 1,
                            tool: 'create_valuation_request',
                            notes: 'Provide companyId and reason.',
                        },
                        {
                            step: 2,
                            tool: 'get_latest_valuation',
                            notes: 'Check status after AI processing completes.',
                        },
                    ],
                },
                set_up_share_classes: {
                    description: 'Define share classes for the company (common, preferred, etc.)',
                    steps: [
                        {
                            step: 1,
                            tool: 'create_share_class',
                            notes: 'Common stock first. classType: common, provide authorizedShares.',
                        },
                        {
                            step: 2,
                            tool: 'create_share_class',
                            notes: 'Preferred if needed. classType: preferred, provide authorizedShares.',
                        },
                    ],
                },
            };
            return {
                content: [{ type: 'text', text: JSON.stringify(workflows, null, 2) }],
            };
        },
    },
    {
        name: 'cap_table_summary',
        description: 'Get a quick overview of the current cap table state — stakeholder count, share classes, ' +
            'open SAFEs, active grants. Use this to understand what is already set up before starting workflows.',
        inputSchema: z.object({
            companyId: z.string().describe('Company ID'),
        }),
        handler: async (input, client) => {
            const params = { companyId: input.companyId, limit: 100 };
            const [stakeholdersRes, shareClassesRes, safesRes, equityPlansRes, grantsRes] = await Promise.allSettled([
                client.get('/api/v1/stakeholders', { params }),
                client.get('/api/v1/share-classes', { params }),
                client.get('/api/v1/safes', { params }),
                client.get('/api/v1/equity-plans', { params }),
                client.get('/api/v1/equity-grants', { params }),
            ]);
            /**
             * Issue #1820 — TWO defects, and the second is what made the first
             * survive.
             *
             * ## Defect 1: the key list did not include the one the API uses
             *
             * `GET /api/v1/safes` returns `{ success, data: [...], pagination }`.
             * There is no `safes` key, and the `Array.isArray(d)` fallback needs `d`
             * itself to be an array — it is an object. So `extract` returned `[]` on a
             * fully successful 200, and `openSafes` was **0 for every company**, with
             * no error anywhere.
             *
             * Measured live on `ainative-studio`, same credential, seconds apart:
             *
             *   cap_table_summary  -> openSafes: 0, unavailable: ['safes']
             *   GET /api/v1/safes  -> 200, 8 rows, 2 of them status 'draft'
             *                         (including a funded $250K investor record)
             *
             * The five endpoints do NOT share a response shape — verified each one
             * live rather than assumed:
             *
             *   /share-classes   bare array                    -> fallback worked
             *   /equity-plans    bare array                    -> fallback worked
             *   /safes           { success, data, pagination }  -> ALWAYS []
             *
             * So two of five counts were right and two of the zeros were legitimately
             * zero, which is exactly why the output looked plausible.
             *
             * `'data'` is added to ALL FIVE key lists, not only the SAFE one. The
             * other four work by accident today; a later API change wrapping
             * `/share-classes` in `{ data }` would silently zero that count with
             * nothing failing. #1398's `findByType` "survived by accident" until the
             * boundary was made explicit — same shape.
             *
             * ## Defect 2: `unavailable` could not see a settled-but-unusable response
             *
             * It was driven solely by `status === 'rejected'`, so a 200 whose body
             * could not be read looked identical to an empty collection. That is how
             * defect 1 hid: the only signal was a zero, and a zero is a legitimate
             * answer.
             *
             * It now reports a collection as unavailable when the response could not
             * be interpreted as a list at all — so "I could not read this" and "this
             * is empty" are distinguishable claims rather than the same `0`. This is
             * #1082's `queryFailed` distinction, applied at the tool boundary.
             *
             * NOTE on the live observation: `unavailable: ['safes']` appeared while
             * the request demonstrably succeeded (`limit: 100` returns all 8 rows), so
             * that entry was itself false. Keeping the `rejected` branch — a genuine
             * transport failure must still be reported — and adding the unreadable
             * branch beside it.
             */
            const extract = (res, keys) => {
                if (res.status === 'rejected')
                    return { rows: [], readable: false };
                const d = res.value.data;
                if (Array.isArray(d))
                    return { rows: d, readable: true };
                if (d && typeof d === 'object') {
                    for (const k of keys) {
                        const v = d[k];
                        if (Array.isArray(v))
                            return { rows: v, readable: true };
                    }
                }
                // A settled response whose body is not a list under any known key. The
                // count would be 0 either way; `readable: false` is what stops that 0
                // being reported as fact.
                return { rows: [], readable: false };
            };
            const stakeholders = extract(stakeholdersRes, ['stakeholders', 'data']);
            const shareClasses = extract(shareClassesRes, ['shareClasses', 'data']);
            const safes = extract(safesRes, ['safes', 'data']);
            const equityPlans = extract(equityPlansRes, ['equityPlans', 'data']);
            const grants = extract(grantsRes, ['grants', 'data']);
            const summary = {
                companyId: input.companyId,
                stakeholders: stakeholders.rows.length,
                shareClasses: shareClasses.rows.length,
                openSafes: safes.rows.filter((s) => s.status === 'open' || s.status === 'draft').length,
                equityPlans: equityPlans.rows.length,
                activeGrants: grants.rows.filter((g) => g.status === 'active').length,
                unavailable: [
                    stakeholders.readable ? null : 'stakeholders',
                    shareClasses.readable ? null : 'share-classes',
                    safes.readable ? null : 'safes',
                    equityPlans.readable ? null : 'equity-plans',
                    grants.readable ? null : 'equity-grants',
                ].filter(Boolean),
            };
            return {
                content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
            };
        },
    },
];
//# sourceMappingURL=meta.js.map