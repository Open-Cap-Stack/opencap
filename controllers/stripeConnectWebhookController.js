/**
 * Stripe Connect Webhook Controller
 * Issue #567: Handle Stripe Connect events for accountant payouts
 *
 * Events handled:
 * - account.updated: Set weekly payout schedule when payouts_enabled becomes true
 * - transfer.created: Log transfer creation
 * - payout.paid: Log successful payout disbursement
 * - payout.failed: Alert on failed payout
 */

const stripeService = require('../services/stripeService');
const User = require('../models/User');

/**
 * Handle account.updated event
 * When an accountant completes Stripe Connect onboarding and payouts_enabled becomes true,
 * configure their payout schedule to weekly (Monday).
 */
async function handleAccountUpdated(event) {
  const account = event.data.object;
  const accountId = account.id;

  if (!account.payouts_enabled) {
    // Payouts not yet enabled, nothing to do
    return;
  }

  // Set weekly payout schedule
  const stripe = stripeService.getStripe();
  await stripe.accounts.update(accountId, {
    settings: {
      payouts: {
        schedule: {
          interval: 'weekly',
          weekly_anchor: 'monday'
        }
      }
    }
  });

  // Look up user and log
  const users = await User.find({ stripeConnectAccountId: accountId });
  const user = users && users.length > 0 ? users[0] : null;
  console.log(
    `[stripe-connect] account.updated: payouts enabled for ${accountId}` +
    (user ? ` (user: ${user.userId})` : '') +
    ' - set weekly payout schedule (Monday)'
  );
}

/**
 * Handle transfer.created event
 * Log the transfer; in future could persist to TransferLog model.
 */
async function handleTransferCreated(event) {
  const transfer = event.data.object;
  console.log(
    `[stripe-connect] transfer.created: ${transfer.id} amount=${transfer.amount} destination=${transfer.destination}`
  );
}

/**
 * Handle payout.paid event
 * Log successful payout; in future will mark transfer as disbursed.
 */
async function handlePayoutPaid(event) {
  const payout = event.data.object;
  console.log(
    `[stripe-connect] payout.paid: ${payout.id} amount=${payout.amount} destination=${payout.destination}`
  );
}

/**
 * Handle payout.failed event
 * Log and alert on failed payout.
 */
async function handlePayoutFailed(event) {
  const payout = event.data.object;
  const failureMessage = payout.failure_message || 'Unknown failure';

  console.error(
    `[stripe-connect] payout.failed: ${payout.id} amount=${payout.amount} ` +
    `destination=${payout.destination} reason="${failureMessage}"`
  );

  // Issue #1985: this called `sendAlert` on `valuation409AEmailService` behind
  // `typeof emailService.sendAlert === 'function'`. No `sendAlert` is defined
  // anywhere in the repo, so the guard evaluated false on every single
  // `payout.failed` event — the alert was unreachable BY CONSTRUCTION and has
  // never fired once. The only trace of money failing to reach an accountant's
  // bank account was the console.error above, which nobody is paged on.
  //
  // Three things changed, and removing the guard is the least important:
  //
  // 1. The call goes to `emailService.sendOperatorAlert`, which exists.
  //    `valuation409AEmailService` was never the right module — it is three
  //    409A-specific templates, reached here only because this handler
  //    required it while naming the local variable `emailService`. That
  //    naming is also what made a call-site audit attribute the bug to the
  //    wrong module, so the misleading local name goes with it.
  //
  // 2. The `typeof` guard is deleted. A guard that silently skips a
  //    money-movement alert is worse than a crash, because a crash is visible.
  //
  // 3. The catch STAYS — a webhook handler must not die because mail is down,
  //    and `handleStripeConnectWebhook` has already answered Stripe 200 by the
  //    time this runs — but it now logs at `error`, not `warn`, and says the
  //    alert was LOST. `console.warn` for a dropped payout alert is the same
  //    invisibility one layer out; it has to be possible to tell "the alert
  //    failed to send" from "no payout failed" by reading logs, which was not
  //    true before and is the actual defect being fixed.
  try {
    const emailService = require('../services/emailService');
    await emailService.sendOperatorAlert({
      subject: `Stripe Connect payout failed: ${payout.id}`,
      message:
        'A Stripe Connect payout failed and the funds did not reach the recipient. ' +
        `Reason given by Stripe: ${failureMessage}`,
      detail: {
        'Payout ID': payout.id,
        Amount: payout.amount,
        Currency: payout.currency,
        Destination: payout.destination,
        'Failure code': payout.failure_code,
        'Failure message': failureMessage
      }
    });
  } catch (emailErr) {
    console.error(
      `[stripe-connect] ALERT NOT SENT for failed payout ${payout.id} ` +
      `(amount=${payout.amount} destination=${payout.destination}): ${emailErr.message}`
    );
  }
}

/**
 * Main webhook handler
 * POST /api/v1/webhooks/stripe-connect
 * Unauthenticated - uses Stripe signature verification
 */
async function handleStripeConnectWebhook(req, res) {
  const signature = req.headers['stripe-signature'];

  if (!signature) {
    return res.status(400).json({ error: 'Missing stripe-signature header' });
  }

  const webhookSecret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  if (!webhookSecret) {
    console.error('[stripe-connect] STRIPE_CONNECT_WEBHOOK_SECRET not configured');
    return res.status(500).json({ error: 'Webhook secret not configured' });
  }

  let event;
  try {
    event = stripeService.constructEvent(req.body, signature, webhookSecret);
  } catch (err) {
    console.error('[stripe-connect] Signature verification failed:', err.message);
    return res.status(400).json({ error: 'Invalid signature' });
  }

  // Return 200 immediately for Stripe, then process async
  res.status(200).json({ received: true });

  // Process event in background (errors logged, not thrown to caller)
  try {
    switch (event.type) {
      case 'account.updated':
        await handleAccountUpdated(event);
        break;
      case 'transfer.created':
        await handleTransferCreated(event);
        break;
      case 'payout.paid':
        await handlePayoutPaid(event);
        break;
      case 'payout.failed':
        await handlePayoutFailed(event);
        break;
      default:
        console.log(`[stripe-connect] Unhandled event type: ${event.type}`);
    }
  } catch (processingErr) {
    console.error(`[stripe-connect] Error processing ${event.type}:`, processingErr);
  }
}

module.exports = {
  handleStripeConnectWebhook,
  // Exported for testing
  handleAccountUpdated,
  handleTransferCreated,
  handlePayoutPaid,
  handlePayoutFailed
};
