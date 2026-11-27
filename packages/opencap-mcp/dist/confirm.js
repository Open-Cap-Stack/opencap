/**
 * The one confirmation gate for irreversible MCP tool calls — issue #1532.
 *
 * WHY THIS MODULE EXISTS
 *
 * #767 introduced a confirmation convention for the two reconciliation write
 * tools, and its own module comment named the gap it was not fixing:
 *
 *     "THE CONFIRMATION CONVENTION IS NEW. Nothing in this package had one —
 *      `mercury_send_payment` sends money with no gate at all."
 *
 * #1532 is that gap. `mercury_send_payment` moves real money through Mercury
 * (ACH, wire or check) and its handler's first statement was the POST.
 *
 * The PRD rule #767 quotes in capitals is broader than the one tool it was
 * applied to:
 *
 *     "reconcile_capital_transaction (or any tool that creates/modifies a
 *      security) MUST require explicit user confirmation before executing ...
 *      No silent agent-driven capitalization changes."
 *
 * Measuring against that rule rather than against the one tool #1532 names
 * found 24 of the 26 write tools in this package ungated, including
 * `create_safe`, `update_safe`, `create_share_class`, `create_equity_grant`
 * and `update_equity_grant` — tools that create or modify a security, which is
 * the rule's own stated bar — plus `delete_document`, which is irreversible.
 *
 * WHY A SHARED MODULE RATHER THAN A COPY PER FILE
 *
 * #767's `confirmationRequired` is private to reconciliation.ts and its risk
 * sentence is hard-coded to "would modify capital reconciliation records on
 * the cap table" — wrong text for a wire transfer. Copying it into each tool
 * file would create exactly the N-independent-copies drift that #1007/#1008
 * (PR #1076) and #1148 (PRs #1519 and #1525) each spent two passes undoing,
 * on a security check. One definition, with the risk sentence as a parameter.
 *
 * WHY THE GATE IS A RETURNED RESULT AND NOT A THROWN ERROR
 *
 * #767's comment gets this right and it is worth restating, because it is the
 * part that actually decides behaviour: an error reads to a model as a failure
 * to retry, while a result reads as an answer to relay. That distinction is
 * what makes the model ask the user rather than immediately calling again with
 * `confirm: true` "to get past the error".
 *
 * WHY THE REFUSAL NAMES THE PENDING ACTION
 *
 * A refusal that says only "confirmation required" asks the user to consent to
 * an unnamed action, which is not meaningful consent. Every call site passes a
 * summary built from the real arguments — recipient, amount, method — so the
 * human approving knows what they are approving.
 */
import { z } from 'zod';
/**
 * The `confirm` field every gated tool puts in its input schema.
 *
 * In the SCHEMA deliberately, not merely enforced in the handler: a model that
 * can see the field knows the gate exists before acting. A model that cannot
 * discovers it by calling the tool — which, for `mercury_send_payment`, would
 * have meant discovering it by sending a payment.
 */
export const confirmField = z
    .boolean()
    .optional()
    .describe('Must be true to execute. Set this ONLY after the user has explicitly approved '
    + 'this specific action. Do not set it on your own initiative.');
/**
 * Build the refusal returned when `confirm !== true`.
 *
 * @param pendingAction What would happen, in concrete terms, built from the
 *   real arguments. Written to be read aloud to a user: "send $2,500.00 via
 *   ACH to recipient rec_123", not "execute payment".
 * @param risk Why this needs approval, in the caller's own domain. Mercury
 *   says money leaves the bank account; a SAFE tool says the cap table
 *   changes. Parameterised precisely so no call site has to fork this
 *   function to reword it.
 */
export function confirmationRequired(pendingAction, risk) {
    return {
        content: [
            {
                type: 'text',
                text: `CONFIRMATION REQUIRED — nothing has been changed.\n\n`
                    + `Pending action: ${pendingAction}\n\n`
                    + `${risk}\n\n`
                    + `Ask the user to approve it explicitly, then call this tool again with `
                    + `confirm: true. Do not set confirm: true on your own initiative.`,
            },
        ],
    };
}
/** Risk sentences, so the wording of each class of change has one definition. */
export const RISK = {
    /** Money leaves the company's bank account. Irreversible once sent. */
    MONEY_OUT: 'This moves REAL MONEY out of the company bank account and is typically '
        + 'IRREVERSIBLE once sent.',
    /** Creates or modifies a security — the PRD rule's own stated bar. */
    SECURITY: 'This creates or modifies a security on the cap table. The PRD forbids '
        + 'silent agent-driven capitalization changes.',
    /** Destroys data with no undo in the API. */
    DESTRUCTIVE: 'This permanently deletes data and cannot be undone through this API.',
    /** Writes a cap-table-adjacent record that a human would normally author. */
    CAP_TABLE_RECORD: 'This writes a record to the company cap table that a person would normally '
        + 'author and review.',
    /** Submits a legal/regulatory attestation on a person's behalf. */
    ATTESTATION: 'This submits a compliance attestation or regulatory filing on a person\'s '
        + 'behalf, which has legal effect.',
    /** Sends an external communication that cannot be recalled. */
    SENDS_EMAIL: 'This sends an external communication that cannot be recalled once sent.',
};
/**
 * Format a USD amount for a refusal message.
 *
 * Its own function because a confirmation prompt that misstates the amount is
 * worse than no prompt: the user approves one number and a different one is
 * sent. Non-finite input is rendered verbatim rather than coerced, so a
 * malformed amount is visible in the prompt instead of being silently
 * displayed as $0.00 and approved.
 */
export function usd(amount) {
    const n = typeof amount === 'number' ? amount : Number(amount);
    if (!Number.isFinite(n))
        return `an invalid amount (${String(amount)})`;
    return `$${n.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    })}`;
}
//# sourceMappingURL=confirm.js.map