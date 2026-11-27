import { z } from 'zod';
import { coerceFloat, coerceInt } from '../schema.js';
/**
 * Capital reconciliation tools — issue #767 (epic #759), PRD §10.
 *
 * Wraps #764's matching engine and #766's actions API so an agent can answer
 * the natural-language questions the issue lists: "reconcile QuickBooks with my
 * cap table", "show financing transactions that haven't been reconciled", "how
 * much capital has entered QuickBooks that isn't recorded in OpenCap", "find
 * the OpenCap investment associated with this $250,000 deposit".
 *
 * THE RULE, stated in capitals in the issue:
 *
 *   "reconcile_capital_transaction (or any tool that creates/modifies a
 *    security) MUST require explicit user confirmation before executing ...
 *    No silent agent-driven capitalization changes."
 *
 * This is the THIRD place that guarantee has to hold, and the riskiest. #764's
 * engine never touches a capital record. #766 only lets a human decision link
 * an existing one. Here the caller is an LLM — and unlike a UI click, nothing
 * about a tool call is inherently a human act. A model that decides on its own
 * that a $250k deposit "is probably" a given SAFE and calls confirm would be
 * exactly the silent agent-driven capitalization change the PRD forbids.
 *
 * THE CONFIRMATION CONVENTION IS NEW. Nothing in this package had one —
 * `mercury_send_payment` sends money with no gate at all. So it is introduced
 * here as:
 *
 *   1. a `confirm: boolean` field in the input schema (so the model can SEE
 *      the gate rather than discovering it by calling and failing),
 *   2. the requirement named in the description (same reason), and
 *   3. a refusal that returns WHAT IT WOULD HAVE DONE, so the human being
 *      asked for approval knows what they are approving.
 *
 * Point 3 matters more than it looks: a refusal that just says "confirmation
 * required" forces the user to consent to an unnamed action, which is not
 * meaningful consent.
 *
 * Only `confirm` gates writes — the four read tools are ungated, because
 * gating them would make the questions above unanswerable and a read cannot
 * change capitalization.
 */
/** Statuses that still need a human: #764 routes every sub-HIGH match here. */
const UNRECONCILED_STATUSES = ['REVIEW_REQUIRED', 'UNMATCHED'];
/** The actions #766 exposes. */
const RECONCILE_ACTIONS = ['confirm', 'reject', 'ignore', 'link'];
/**
 * A refusal that names the pending action.
 *
 * Returned as a normal tool result rather than thrown: an error would read to
 * the model as a failure to retry, while a result reads as an answer to relay.
 * The distinction decides whether the model asks the user or just calls again.
 */
function confirmationRequired(summary) {
    return {
        content: [
            {
                type: 'text',
                text: `CONFIRMATION REQUIRED — nothing has been changed.\n\n`
                    + `Pending action: ${summary}\n\n`
                    + `This would modify capital reconciliation records on the cap table. `
                    + `Ask the user to approve it explicitly, then call this tool again with `
                    + `confirm: true. Do not set confirm: true on your own initiative.`,
            },
        ],
    };
}
const json = (data) => ({
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
});
export const reconciliationTools = [
    {
        name: 'quickbooks_connection_status',
        description: 'Check whether this company has a QuickBooks accounting connection, and when it last synced. '
            + 'Use this first when a reconciliation question might fail simply because QuickBooks was never connected.',
        inputSchema: z.object({}),
        handler: async (_input, client) => {
            // Issue #768 (self-review of #767): this called
            // `/integrations/quickbooks/connection`, which DOES NOT EXIST — the
            // router only serves `/sync` and `/status`. The tool would have 404'd on
            // every call. Caught by auditing my own #767 work against the real route
            // table rather than against the endpoint name I assumed.
            const { data } = await client.get('/api/v1/integrations/quickbooks/status');
            return json(data);
        },
    },
    {
        name: 'sync_quickbooks',
        // Issue #1682: this description was ASPIRATIONAL until that fix. The sync
        // endpoint pulled transactions and stopped — nothing re-ran matching,
        // because #763 and #764 were never connected. So the tool asked a human to
        // approve a write on the strength of a capability it did not have, and an
        // LLM caller would report matching as done.
        //
        // That is worse than a stale code comment: a comment misleads the next
        // developer, this misled the model AND the user at the moment of consent,
        // on a money-adjacent operation (#1532's concern).
        //
        // #1682 wired the matcher into quickbooksSyncService.syncTransactions, so
        // the sentence below is now TRUE. It must not be allowed to drift back into
        // a promise: if that wiring is ever removed, this description has to change
        // in the same commit.
        description: 'Pull new transactions from QuickBooks into OpenCap and re-run capital reconciliation matching. '
            + 'This is a WRITE operation and requires explicit user confirmation: call with confirm: true only '
            + 'after the user has approved it.',
        inputSchema: z.object({
            confirm: z
                .boolean()
                .optional()
                .describe('Must be true to execute. Set this only after the user explicitly approves the sync.'),
            since: z
                .string()
                .optional()
                .describe('Optional ISO date — only pull transactions on or after this date.'),
        }),
        handler: async (input, client) => {
            if (input.confirm !== true) {
                return confirmationRequired(`sync QuickBooks transactions into OpenCap${input.since ? ` since ${input.since}` : ''} and re-run reconciliation matching`);
            }
            const body = {};
            if (input.since)
                body.since = input.since;
            const { data } = await client.post('/api/v1/integrations/quickbooks/sync', body);
            return json(data);
        },
    },
    {
        name: 'get_capital_reconciliation_summary',
        description: 'Get counts of capital reconciliation rows by status (MATCHED, REVIEW_REQUIRED, UNMATCHED, '
            + 'RECONCILED, IGNORED). Answers "how much capital has entered QuickBooks that is not yet '
            + 'recorded in OpenCap" — REVIEW_REQUIRED plus UNMATCHED is the outstanding work.',
        inputSchema: z.object({}),
        handler: async (_input, client) => {
            const { data } = await client.get('/api/v1/capital-reconciliation/summary');
            return json(data);
        },
    },
    {
        name: 'list_unreconciled_transactions',
        description: 'List accounting transactions that still need a human decision — those in REVIEW_REQUIRED or '
            + 'UNMATCHED. Answers "show financing transactions that have not been reconciled". Each row '
            + 'includes the suggested capital record, its confidence score, and the match signals explaining why.',
        inputSchema: z.object({
            status: z
                .enum(UNRECONCILED_STATUSES)
                .optional()
                .describe('Narrow to one status. Omit to get both REVIEW_REQUIRED and UNMATCHED.'),
            limit: coerceInt('Maximum rows to return').optional().default(50),
        }),
        handler: async (input, client) => {
            // One request per status when none is named, because #766's list filter
            // is a single equality term — asking for both in one call would silently
            // return only one of them.
            const statuses = input.status ? [input.status] : [...UNRECONCILED_STATUSES];
            const rows = [];
            for (const status of statuses) {
                // eslint-disable-next-line no-await-in-loop
                const { data } = await client.get(`/api/v1/capital-reconciliation?status=${encodeURIComponent(status)}`);
                const page = (data?.data ?? data?.reconciliations ?? data);
                if (Array.isArray(page))
                    rows.push(...page);
            }
            return json({ total: rows.length, data: rows.slice(0, input.limit ?? 50) });
        },
    },
    {
        name: 'find_capital_match',
        description: 'Find the OpenCap capital record (SAFE, convertible note, etc.) that a given accounting '
            + 'transaction appears to correspond to. Answers "find the OpenCap investment associated with '
            + 'this $250,000 deposit". Returns the match signals and confidence so the suggestion can be '
            + 'checked — it does NOT confirm anything.',
        inputSchema: z.object({
            amount: coerceFloat('Transaction amount to search for').optional(),
            counterparty: z
                .string()
                .optional()
                .describe('Investor or entity name on the transaction, e.g. "Acme Ventures"'),
            transactionId: z
                .string()
                .optional()
                .describe('Specific accounting transaction id, if known'),
        }),
        handler: async (input, client) => {
            const { data } = await client.get('/api/v1/capital-reconciliation');
            const all = (data?.data ?? data?.reconciliations ?? data);
            const rows = Array.isArray(all) ? all : [];
            // Filtered client-side on purpose: #766's list endpoint filters by
            // status only, and inventing query params it does not implement would be
            // a silently-ignored filter — the #896 failure, where the caller
            // believes it narrowed and gets everything.
            const wantedAmount = typeof input.amount === 'number' ? Math.abs(input.amount) : null;
            const wantedParty = input.counterparty
                ? String(input.counterparty).toLowerCase()
                : null;
            const matches = rows.filter((r) => {
                if (input.transactionId && r.accountingTransactionId !== input.transactionId)
                    return false;
                if (wantedAmount !== null) {
                    const signals = (r.matchSignals ?? {});
                    const txAmount = Math.abs(Number(signals.transactionAmount ?? NaN));
                    if (!Number.isFinite(txAmount) || Math.abs(txAmount - wantedAmount) >= 0.005)
                        return false;
                }
                if (wantedParty) {
                    const signals = (r.matchSignals ?? {});
                    const party = String(signals.transactionCounterparty ?? '').toLowerCase();
                    if (!party.includes(wantedParty) && !wantedParty.includes(party))
                        return false;
                }
                return true;
            });
            return json({
                total: matches.length,
                data: matches,
                note: 'Confidence and matchSignals explain why each was suggested. Nothing is confirmed — '
                    + 'use reconcile_capital_transaction (with user approval) to act on one.',
            });
        },
    },
    {
        name: 'reconcile_capital_transaction',
        description: 'Act on a capital reconciliation row: confirm the suggested match, reject it, ignore the '
            + 'transaction as unrelated to capitalization, or link it to a specific capital record. '
            + 'This MODIFIES cap-table reconciliation records and therefore requires explicit user '
            + 'confirmation — call with confirm: true only after the user has approved the specific action. '
            + 'It never creates a new SAFE, note or equity record.',
        inputSchema: z.object({
            reconciliationId: z.string().describe('The reconciliation row to act on'),
            action: z
                .enum(RECONCILE_ACTIONS)
                .describe('confirm | reject | ignore | link'),
            capitalRecordType: z
                .string()
                .optional()
                .describe('Required for action=link: e.g. "safe" or "convertible_note"'),
            capitalRecordId: z
                .string()
                .optional()
                .describe('Required for action=link: the id of the capital record to attach'),
            notes: z
                .string()
                .optional()
                .describe('Optional note recorded on the audit trail alongside the decision'),
            confirm: z
                .boolean()
                .optional()
                .describe('Must be true to execute. Set this only after the user explicitly approves this exact action.'),
        }),
        handler: async (input, client) => {
            const target = input.action === 'link'
                ? `link reconciliation ${input.reconciliationId} to ${input.capitalRecordType ?? '(no type given)'} ${input.capitalRecordId ?? '(no id given)'}`
                : `${input.action} reconciliation ${input.reconciliationId}`;
            // Gated BEFORE validation, so a refusal never leaks whether the row or
            // the record exists to an unconfirmed caller.
            if (input.confirm !== true) {
                return confirmationRequired(target);
            }
            if (input.action === 'link' && (!input.capitalRecordType || !input.capitalRecordId)) {
                return {
                    content: [
                        {
                            type: 'text',
                            text: 'action=link requires both capitalRecordType and capitalRecordId. '
                                + 'Use find_capital_match or the cap-table tools to identify the record first.',
                        },
                    ],
                };
            }
            // Only the fields #766 accepts. `matchedBy` is deliberately absent from
            // the schema AND from this body: #766 takes the actor from the token, and
            // an agent-supplied actor would be a forged attribution on a cap-table
            // decision (#949's class).
            const body = {};
            if (input.notes)
                body.notes = input.notes;
            if (input.action === 'link') {
                body.capitalRecordType = input.capitalRecordType;
                body.capitalRecordId = input.capitalRecordId;
            }
            const { data } = await client.post(`/api/v1/capital-reconciliation/${encodeURIComponent(input.reconciliationId)}/${input.action}`, body);
            return json(data);
        },
    },
];
//# sourceMappingURL=reconciliation.js.map