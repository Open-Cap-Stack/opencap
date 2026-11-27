import { z } from 'zod';
export const boardTools = [
    {
        name: 'list_board_meetings',
        description: 'List all board meetings. Returns meeting details including date, type, agenda, and status.',
        inputSchema: z.object({}),
        handler: async (_input, client) => {
            const { data } = await client.get('/api/v1/board-meetings');
            const meetings = data.meetings ?? data;
            return {
                content: [{ type: 'text', text: JSON.stringify(meetings, null, 2) }],
            };
        },
    },
    {
        name: 'create_board_meeting',
        description: 'Create a new board meeting with title, date, type, location, agenda, and status.',
        inputSchema: z.object({
            title: z.string().describe('Title of the board meeting'),
            date: z.string().describe('Meeting date in ISO 8601 format (YYYY-MM-DDTHH:mm:ss)'),
            type: z
                .enum(['regular', 'special', 'annual', 'emergency'])
                .optional()
                .default('regular')
                .describe('Type of board meeting'),
            location: z.string().optional().describe('Meeting location or video call link'),
            agenda: z.string().optional().describe('Meeting agenda text'),
            status: z
                .enum(['scheduled', 'in_progress', 'completed', 'cancelled'])
                .optional()
                .default('scheduled')
                .describe('Meeting status'),
        }),
        handler: async (input, client) => {
            const { data } = await client.post('/api/v1/board-meetings', input);
            return {
                content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            };
        },
    },
    {
        name: 'list_board_members',
        description: 'List all board members with their roles and contact information.',
        inputSchema: z.object({}),
        handler: async (_input, client) => {
            const { data } = await client.get('/api/v1/board-members');
            const members = data.members ?? data;
            return {
                content: [{ type: 'text', text: JSON.stringify(members, null, 2) }],
            };
        },
    },
    {
        name: 'create_board_member',
        description: 'Add a new board member with name, email, role, and board-specific role.',
        inputSchema: z.object({
            firstName: z.string().describe('First name of the board member'),
            lastName: z.string().describe('Last name of the board member'),
            email: z.string().describe('Email address of the board member'),
            role: z.string().optional().describe('Company role (e.g. "CEO", "CTO", "Investor")'),
            /**
             * Issue #1587 (found while sweeping the sibling tools this issue asked
             * about): `boardRole` is read by NOTHING in this codebase — grep finds it
             * only here and in this package's own build output. The board-members
             * route stores it via its body spread but every reader uses `role`, which
             * it defaults to 'Director'.
             *
             * Kept, because it is stored and is harmless, but the default is removed:
             * silently stamping 'member' on every agent-created board member writes a
             * value no reader consults, and the `.default()` is exactly the mechanism
             * that turned the status enum above into a real defect. An explicit
             * caller value still round-trips.
             */
            boardRole: z
                .enum(['chair', 'member', 'observer', 'secretary'])
                .optional()
                .describe('Role on the board. Note: `role` is the field the API actually reads.'),
        }),
        handler: async (input, client) => {
            const { data } = await client.post('/api/v1/board-members', input);
            return {
                content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            };
        },
    },
    {
        name: 'list_board_resolutions',
        description: 'List all board resolutions with their status, type, and voting results.',
        inputSchema: z.object({}),
        handler: async (_input, client) => {
            const { data } = await client.get('/api/v1/board-resolutions');
            const resolutions = data.resolutions ?? data;
            return {
                content: [{ type: 'text', text: JSON.stringify(resolutions, null, 2) }],
            };
        },
    },
    {
        name: 'create_board_resolution',
        description: 'Create a new board resolution for voting or record-keeping.',
        inputSchema: z.object({
            title: z.string().describe('Title of the resolution'),
            description: z.string().describe('Full text or description of the resolution'),
            /**
             * Issue #1587: the model's field is `resolutionType`
             * (models/BoardResolution.js:97), not `type`. The route spreads the body,
             * so a `type` key was stored as a field nothing in the codebase reads
             * while `resolutionType` stayed empty. Mapped in the handler below.
             *
             * No enum: `resolutionType` carries none in the model, so constraining it
             * here would reject values the API accepts — the opposite of the status
             * bug, and just as wrong.
             */
            resolutionType: z
                .string()
                .optional()
                .describe('Type of resolution (e.g. "ordinary", "special", "written_consent", "unanimous")'),
            /**
             * Issue #1587: NOT exposed as a caller-settable enum any more.
             *
             * This declared ['draft','proposed','approved','rejected','tabled'] with
             * `.default('draft')`. The real set is RESOLUTION_STATUS =
             * ['pending','passed','failed','withdrawn'] — NONE of the five overlapped,
             * not even the default.
             *
             * The default is what made it a bug rather than a documentation nit. The
             * route does `status: req.body.status || 'pending'`, and zod filled
             * 'draft' whenever a caller omitted status — truthy, so the fallback never
             * fired. And ZeroDBModel only THROWS on an enum violation when a model
             * opts in with `enforceSchema: true`, which BoardResolution does not
             * (verified) — so the write proceeded with a warning and created a real
             * governance row stuck outside the status lifecycle: unreachable by
             * `tallyVotes`, and never able to satisfy `recordResolutionVote`'s
             * `status === 'withdrawn'` precondition.
             *
             * Omitted rather than corrected to the right four values, because a
             * resolution is only ever CREATED as 'pending'. 'passed'/'failed' are
             * outcomes of voting (POST /:id/vote) and 'withdrawn' of withdrawal —
             * letting an agent assert any of them at creation time would let it
             * record a resolution as passed without a single vote. The point of
             * #1587 is that an agent could silently create an invalid governance
             * record; being able to silently create a *passed* one is worse.
             */
            category: z
                .string()
                .optional()
                .describe('Category (e.g. "equity", "compensation", "governance", "finance")'),
        }),
        handler: async (input, client) => {
            // `status` is deliberately absent, so the route's `|| 'pending'` applies.
            const { data } = await client.post('/api/v1/board-resolutions', input);
            return {
                content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            };
        },
    },
];
//# sourceMappingURL=board.js.map