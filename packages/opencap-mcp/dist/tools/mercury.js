import { z } from 'zod';
import { coerceFloat, coerceInt } from '../schema.js';
export const mercuryTools = [
    {
        name: 'mercury_balance',
        description: 'Get Mercury bank account balance, burn rate, and runway months. ' +
            'Useful for quick financial health checks and investor updates.',
        inputSchema: z.object({}),
        handler: async (_input, client) => {
            const { data } = await client.get('/api/v1/integrations/mercury/balance');
            return {
                content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            };
        },
    },
    {
        name: 'mercury_activity',
        description: 'Get Mercury transaction activity feed. Supports pagination and date filtering.',
        inputSchema: z.object({
            limit: coerceInt('Maximum number of transactions to return').optional().default(25),
            offset: coerceInt('Number of transactions to skip for pagination').optional().default(0),
            startDate: z
                .string()
                .optional()
                .describe('Start date filter in ISO 8601 format (YYYY-MM-DD)'),
            endDate: z
                .string()
                .optional()
                .describe('End date filter in ISO 8601 format (YYYY-MM-DD)'),
        }),
        handler: async (input, client) => {
            const { data } = await client.get('/api/v1/integrations/mercury/activity', {
                params: input,
            });
            const transactions = data.transactions ?? data;
            return {
                content: [{ type: 'text', text: JSON.stringify(transactions, null, 2) }],
            };
        },
    },
    {
        name: 'mercury_recipients',
        description: 'List Mercury payment recipients configured for your account.',
        inputSchema: z.object({}),
        handler: async (_input, client) => {
            const { data } = await client.get('/api/v1/integrations/mercury/recipients');
            const recipients = data.recipients ?? data;
            return {
                content: [{ type: 'text', text: JSON.stringify(recipients, null, 2) }],
            };
        },
    },
    {
        name: 'mercury_send_payment',
        /**
         * Issue #1532: this is the only tool in this module with an irreversible
         * financial side effect, and it was the only one with no gate — the gap
         * `reconciliation.ts`'s module comment named ("mercury_send_payment sends
         * money with no gate at all") when it introduced the confirmation
         * convention for cap-table writes.
         *
         * Same convention applied here, for the reason that file gives: nothing
         * about a tool call is inherently a human act, so a model that decides on
         * its own that a payment "should" go out would otherwise move real money
         * with no human in the loop.
         *
         * The backend endpoint enforces this too (controllers/
         * mercuryPaymentController.js, same issue). That is not redundancy: the
         * field here makes the gate VISIBLE to the model rather than something it
         * discovers by calling and failing, while the endpoint makes it REAL for
         * every other caller. Neither is sufficient alone.
         */
        description: 'Send a payment through Mercury (ACH, wire, or check). MOVES REAL MONEY and is '
            + 'typically irreversible once sent. Requires confirm: true, which you must NOT set '
            + 'on your own initiative — ask the user to approve the exact amount and recipient '
            + 'first. Calling without confirm returns a summary of what would happen and sends nothing.',
        inputSchema: z.object({
            recipientId: z.string().describe('ID of the payment recipient'),
            amount: coerceFloat('Payment amount in USD'),
            paymentMethod: z
                .enum(['ach', 'wire', 'check'])
                .optional()
                .default('ach')
                .describe('Payment method (defaults to ACH)'),
            note: z.string().optional().describe('Optional memo or note for the payment'),
            confirm: z
                .boolean()
                .optional()
                .describe('Must be true to actually send. Only set this after the user has explicitly '
                + 'approved this specific payment. Never set it on your own initiative.'),
        }),
        handler: async (input, client) => {
            const { confirm, ...payment } = input;
            if (confirm !== true) {
                // Returned as a RESULT, not thrown. An error reads to a model as a
                // failure worth retrying; a result reads as an answer to relay to the
                // user — which is the difference between asking for approval and just
                // calling again. Same reasoning as reconciliation.ts.
                const method = (payment.paymentMethod ?? 'ach').toUpperCase();
                return {
                    content: [
                        {
                            type: 'text',
                            text: `CONFIRMATION REQUIRED — no payment has been sent.\n\n`
                                + `Pending action: send ${method} payment of ${payment.amount} USD `
                                + `to recipient ${payment.recipientId}`
                                + `${payment.note ? ` (note: ${payment.note})` : ''}\n\n`
                                + `This moves real money out of the company's bank account and is `
                                + `typically irreversible once sent. Ask the user to approve this exact `
                                + `amount and recipient, then call this tool again with confirm: true. `
                                + `Do not set confirm: true on your own initiative.`,
                        },
                    ],
                };
            }
            const { data } = await client.post('/api/v1/integrations/mercury/payments', {
                ...payment,
                confirm: true,
            });
            return {
                content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            };
        },
    },
    {
        name: 'mercury_financial_summary',
        description: 'Get a financial metrics summary from Mercury suitable for investor updates. ' +
            'Includes revenue, expenses, burn rate, runway, and key financial ratios.',
        inputSchema: z.object({}),
        handler: async (_input, client) => {
            const { data } = await client.get('/api/v1/integrations/mercury/financial-summary');
            return {
                content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            };
        },
    },
];
//# sourceMappingURL=mercury.js.map